from datetime import timedelta
from io import StringIO
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient, APITestCase

from .models import Conversation, Message, PendingMediaUpload, Profile, User


def _make_user(username, display_name):
    user = User.objects.create_user(username=username, password="pass1234")
    profile = Profile.objects.create(
        user=user,
        profile_id=Profile.generate_unique_profile_id(),
        display_name=display_name,
    )
    return user, profile


class UnreadPositioningRetentionAndVideoTests(APITestCase):
    def setUp(self):
        self.user_a, self.prof_a = _make_user("alice_ret", "Alice")
        self.user_b, self.prof_b = _make_user("bob_ret", "Bob")
        self.user_c, self.prof_c = _make_user("charlie_ret", "Charlie")
        self.conv, _ = Conversation.get_or_create_between(self.user_a, self.user_b)

        self.client_a = APIClient()
        self.client_a.force_authenticate(user=self.user_a)
        self.client_b = APIClient()
        self.client_b.force_authenticate(user=self.user_b)
        self.client_c = APIClient()
        self.client_c.force_authenticate(user=self.user_c)

    def test_prefetch_does_not_mark_read_and_mark_read_endpoint_works(self):
        m1 = Message.objects.create(conversation=self.conv, sender=self.user_b, content="Unread 1")
        m2 = Message.objects.create(conversation=self.conv, sender=self.user_b, content="Unread 2")

        # Dashboard prefetch with mark_read=0 must NOT mark messages read
        res_prefetch = self.client_a.get(f"/api/auth/conversations/{self.conv.id}/messages/?limit=50&mark_read=0")
        self.assertEqual(res_prefetch.status_code, 200)
        self.assertEqual(res_prefetch.json()["unread_count"], 2)
        self.assertEqual(res_prefetch.json()["first_unread_id"], m1.id)
        self.assertFalse(Message.objects.get(id=m1.id).is_read)

        # Explicit mark-read endpoint marks them seen
        res_mark = self.client_a.post(f"/api/auth/conversations/{self.conv.id}/mark-read/")
        self.assertEqual(res_mark.status_code, 200)
        self.assertEqual(res_mark.json()["updated_count"], 2)
        self.assertTrue(Message.objects.get(id=m1.id).is_read)
        self.assertEqual(Message.objects.get(id=m2.id).status, "seen")

        # Subsequent open reports 0 unread and null first_unread_id
        res_reopen = self.client_a.get(f"/api/auth/conversations/{self.conv.id}/messages/?limit=50&mark_read=0")
        self.assertEqual(res_reopen.json()["unread_count"], 0)
        self.assertIsNone(res_reopen.json()["first_unread_id"])

    def test_around_id_and_forward_pagination_for_large_unread_backlog(self):
        msgs = [
            Message(conversation=self.conv, sender=self.user_b, content=f"Msg {i}")
            for i in range(70)
        ]
        Message.objects.bulk_create(msgs)
        all_ids = list(Message.objects.filter(conversation=self.conv).order_by("id").values_list("id", flat=True))
        first_id = all_ids[0]

        res_around = self.client_a.get(
            f"/api/auth/conversations/{self.conv.id}/messages/?around_id={first_id}&limit=20&mark_read=0"
        )
        self.assertEqual(res_around.status_code, 200)
        data = res_around.json()
        self.assertTrue(data["has_more_newer"])
        returned_ids = [m["id"] for m in data["messages"]]
        self.assertIn(first_id, returned_ids)

        last_loaded = returned_ids[-1]
        res_newer = self.client_a.get(
            f"/api/auth/conversations/{self.conv.id}/messages/?since_id={last_loaded}&limit=100&direction=asc&mark_read=0"
        )
        self.assertEqual(res_newer.status_code, 200)
        self.assertFalse(res_newer.json()["has_more_newer"])
        self.assertEqual(res_newer.json()["messages"][-1]["id"], all_ids[-1])

    @override_settings(MESSAGE_RETENTION_FILTER_ENABLED=True)
    def test_expired_messages_hidden_from_apis_and_media_and_replies(self):
        expired_msg = Message.objects.create(
            conversation=self.conv,
            sender=self.user_b,
            content="Old secret",
            message_type="image",
            image_storage_id="lynqo_chat_auth/old_img",
            file_size=1024,
        )
        Message.objects.filter(id=expired_msg.id).update(
            created_at=timezone.now() - timedelta(hours=49)
        )
        fresh_reply = Message.objects.create(
            conversation=self.conv,
            sender=self.user_a,
            content="Fresh reply",
            reply_to=expired_msg,
        )

        # List API hides expired message and masks expired reply_to_details
        res_msgs = self.client_a.get(f"/api/auth/conversations/{self.conv.id}/messages/?mark_read=0")
        self.assertEqual(res_msgs.status_code, 200)
        msgs = res_msgs.json()["messages"]
        self.assertEqual(len(msgs), 1)
        self.assertEqual(msgs[0]["id"], fresh_reply.id)
        self.assertTrue(msgs[0]["reply_to_details"]["is_deleted"])
        self.assertEqual(msgs[0]["reply_to_details"]["content"], "")

        # Conversation preview & unread count exclude expired messages
        res_convs = self.client_a.get("/api/auth/conversations/")
        conv_data = res_convs.json()["conversations"][0]
        self.assertEqual(conv_data["last_message"]["id"], fresh_reply.id)
        self.assertEqual(conv_data["unread_count"], 0)

        # Expired media endpoint returns 404
        res_media = self.client_a.get(
            f"/api/auth/conversations/{self.conv.id}/messages/{expired_msg.id}/image/?json=1"
        )
        self.assertEqual(res_media.status_code, 404)

    @override_settings(
        MESSAGE_RETENTION_FILTER_ENABLED=True,
        CLOUDINARY_CLOUD_NAME="test_cloud",
        CLOUDINARY_API_KEY="test_key",
        CLOUDINARY_API_SECRET="test_secret",
    )
    def test_cleanup_command_dry_run_retry_and_reference_safety(self):
        expired_text = Message.objects.create(conversation=self.conv, sender=self.user_a, content="Old text")
        expired_vid = Message.objects.create(
            conversation=self.conv,
            sender=self.user_b,
            message_type="video",
            video_storage_id="lynqo_video_auth/old_vid",
            video_thumbnail_id="lynqo_video_thumb_auth/old_vthumb",
            file_size=500000,
        )
        shared_img_expired = Message.objects.create(
            conversation=self.conv,
            sender=self.user_a,
            message_type="image",
            image_storage_id="lynqo_chat_auth/shared_asset",
            file_size=1000,
        )
        shared_img_valid = Message.objects.create(
            conversation=self.conv,
            sender=self.user_b,
            message_type="image",
            image_storage_id="lynqo_chat_auth/shared_asset",
            file_size=1000,
        )
        Message.objects.filter(id__in=[expired_text.id, expired_vid.id, shared_img_expired.id]).update(
            created_at=timezone.now() - timedelta(hours=50)
        )

        # Dry run must not delete anything
        dry_out = StringIO()
        call_command("cleanup_expired_messages", "--dry-run", stdout=dry_out)
        self.assertIn("Expired messages total: 3", dry_out.getvalue())
        self.assertEqual(Message.objects.count(), 4)

        # Simulate transient Cloudinary error on video destroy -> keeps expired_vid for safe retry
        def destroy_side_effect(public_id, **kwargs):
            if public_id == "lynqo_video_auth/old_vid":
                raise RuntimeError("Cloudinary temporary 503")
            return {"result": "ok"}

        with patch("cloudinary.uploader.destroy", side_effect=destroy_side_effect) as mock_destroy:
            out1 = StringIO()
            call_command("cleanup_expired_messages", stdout=out1)
            # shared_asset must NOT be destroyed because shared_img_valid is <48h
            destroyed_ids = [c.args[0] for c in mock_destroy.call_args_list]
            self.assertNotIn("lynqo_chat_auth/shared_asset", destroyed_ids)
            self.assertIn("lynqo_video_auth/old_vid", destroyed_ids)

        # expired_text & shared_img_expired deleted; expired_vid retained for retry; shared_img_valid preserved
        self.assertFalse(Message.objects.filter(id=expired_text.id).exists())
        self.assertFalse(Message.objects.filter(id=shared_img_expired.id).exists())
        self.assertTrue(Message.objects.filter(id=expired_vid.id).exists())
        self.assertTrue(Message.objects.filter(id=shared_img_valid.id).exists())

        # Second run succeeds cleanly and removes expired_vid
        with patch("cloudinary.uploader.destroy", return_value={"result": "ok"}):
            out2 = StringIO()
            call_command("cleanup_expired_messages", stdout=out2)
        self.assertFalse(Message.objects.filter(id=expired_vid.id).exists())
        self.assertTrue(Message.objects.filter(id=shared_img_valid.id).exists())
        self.assertTrue(Conversation.objects.filter(id=self.conv.id).exists())

    def test_video_multipart_upload_validation_range_streaming_and_auth(self):
        # Invalid format rejected
        bad_file = SimpleUploadedFile("bad.avi", b"RIFF0000AVI ", content_type="video/x-msvideo")
        res_bad = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/",
            {"video": bad_file, "duration_seconds": "5"},
            format="multipart",
        )
        self.assertEqual(res_bad.status_code, 400)

        # Valid MP4 magic bytes (ftyp) accepted
        mp4_bytes = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + (b"\x00" * 1024)
        good_file = SimpleUploadedFile("clip.mp4", mp4_bytes, content_type="video/mp4")
        res_ok = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/",
            {
                "video": good_file,
                "duration_seconds": "12",
                "client_message_id": "vid-test-1",
            },
            format="multipart",
        )
        self.assertEqual(res_ok.status_code, 201)
        msg_data = res_ok.json()["message"]
        self.assertEqual(msg_data["message_type"], "video")
        self.assertEqual(msg_data["duration_seconds"], 12)
        msg_id = msg_data["id"]

        # Unauthorized third user gets 403
        res_unauth = self.client_c.get(
            f"/api/auth/conversations/{self.conv.id}/messages/{msg_id}/video/"
        )
        self.assertEqual(res_unauth.status_code, 403)

        # Participant can stream with HTTP Range (206 Partial Content)
        res_range = self.client_b.get(
            f"/api/auth/conversations/{self.conv.id}/messages/{msg_id}/video/",
            HTTP_RANGE="bytes=0-15",
        )
        self.assertEqual(res_range.status_code, 206)
        self.assertEqual(res_range["Accept-Ranges"], "bytes")
        self.assertTrue(res_range["Content-Range"].startswith("bytes 0-15/"))

    @override_settings(
        CLOUDINARY_CLOUD_NAME="test_cloud",
        CLOUDINARY_API_KEY="test_key",
        CLOUDINARY_API_SECRET="test_secret",
    )
    def test_video_signed_direct_upload_and_delete(self):
        # Step 1: Sign
        res_sign = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/sign/",
            {"file_size": 2048000, "duration_seconds": 15, "mime_type": "video/mp4", "filename": "cam.mp4"},
            format="json",
        )
        self.assertEqual(res_sign.status_code, 200)
        sign_data = res_sign.json()
        self.assertEqual(sign_data["mode"], "cloudinary_direct")
        upload_token = sign_data["upload_token"]

        # Step 2: Complete with Cloudinary API verification
        with patch(
            "cloudinary.api.resource",
            return_value={"bytes": 2048000, "duration": 15.2, "format": "mp4", "width": 1280, "height": 720},
        ):
            res_complete = self.client_a.post(
                f"/api/auth/conversations/{self.conv.id}/messages/video/complete/",
                {"upload_token": upload_token, "has_thumbnail": True, "client_message_id": "vid-cld-1"},
                format="json",
            )
        self.assertEqual(res_complete.status_code, 201)
        vid_id = res_complete.json()["message"]["id"]

        # Delete for everyone destroys both video & thumbnail on Cloudinary
        with patch("cloudinary.uploader.destroy", return_value={"result": "ok"}) as mock_destroy:
            res_del = self.client_a.delete(
                f"/api/auth/conversations/{self.conv.id}/messages/{vid_id}/delete/?type=everyone"
            )
            self.assertEqual(res_del.status_code, 200)
            self.assertEqual(mock_destroy.call_count, 2)

    def test_existing_messages_remain_visible_when_retention_filter_disabled(self):
        old_msg = Message.objects.create(conversation=self.conv, sender=self.user_b, content="Legacy >48h")
        Message.objects.filter(id=old_msg.id).update(created_at=timezone.now() - timedelta(hours=72))

        res_msgs = self.client_a.get(f"/api/auth/conversations/{self.conv.id}/messages/?mark_read=0")
        self.assertEqual(res_msgs.status_code, 200)
        self.assertFalse(res_msgs.json()["retention_enabled"])
        self.assertEqual(len(res_msgs.json()["messages"]), 1)
        self.assertEqual(res_msgs.json()["messages"][0]["id"], old_msg.id)

        # Permanent cleanup must refuse to delete while MESSAGE_RETENTION_FILTER_ENABLED is False
        out_refuse = StringIO()
        call_command("cleanup_expired_messages", stdout=out_refuse)
        self.assertIn("Refusing permanent cleanup", out_refuse.getvalue())
        self.assertTrue(Message.objects.filter(id=old_msg.id).exists())

    @override_settings(
        MESSAGE_RETENTION_FILTER_ENABLED=True,
        CLOUDINARY_CLOUD_NAME="test_cloud",
        CLOUDINARY_API_KEY="test_key",
        CLOUDINARY_API_SECRET="test_secret",
    )
    def test_camera_vs_gallery_video_limits_and_abandoned_upload_cleanup(self):
        # Camera source rejects > 50MB and > 60s
        res_cam_big = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/sign/",
            {"file_size": 55 * 1024 * 1024, "duration_seconds": 30, "mime_type": "video/mp4", "upload_source": "camera"},
            format="json",
        )
        self.assertEqual(res_cam_big.status_code, 400)

        res_cam_long = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/sign/",
            {"file_size": 10 * 1024 * 1024, "duration_seconds": 75, "mime_type": "video/mp4", "upload_source": "camera"},
            format="json",
        )
        self.assertEqual(res_cam_long.status_code, 400)

        # Gallery source allows > 50MB and > 60s without arbitrary app-level cap
        res_gal = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/sign/",
            {"file_size": 85 * 1024 * 1024, "duration_seconds": 180, "mime_type": "video/mp4", "upload_source": "gallery"},
            format="json",
        )
        self.assertEqual(res_gal.status_code, 200)
        pending_pid = res_gal.json()["video"]["public_id"]
        self.assertTrue(PendingMediaUpload.objects.filter(video_public_id=pending_pid).exists())

        # Active upload (< 6 hours) must NOT be deleted
        with patch("cloudinary.uploader.destroy", return_value={"result": "ok"}) as mock_destroy_active:
            call_command("cleanup_expired_messages", stdout=StringIO())
            self.assertEqual(mock_destroy_active.call_count, 0)
        self.assertTrue(PendingMediaUpload.objects.filter(video_public_id=pending_pid).exists())

        # Mark pending upload as abandoned (> 6 hours old) and verify cleanup destroys it
        PendingMediaUpload.objects.filter(video_public_id=pending_pid).update(
            created_at=timezone.now() - timedelta(hours=7)
        )
        with patch("cloudinary.uploader.destroy", return_value={"result": "ok"}) as mock_destroy:
            call_command("cleanup_expired_messages", stdout=StringIO())
            destroyed_ids = [c.args[0] for c in mock_destroy.call_args_list]
            self.assertIn(pending_pid, destroyed_ids)
        self.assertFalse(PendingMediaUpload.objects.filter(video_public_id=pending_pid).exists())

    def test_media_download_disposition_and_authorization(self):
        mp4_bytes = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + (b"\x00" * 512)
        vid_file = SimpleUploadedFile("clip.mp4", mp4_bytes, content_type="video/mp4")
        res_up = self.client_a.post(
            f"/api/auth/conversations/{self.conv.id}/messages/video/",
            {"video": vid_file, "duration_seconds": "10", "upload_source": "gallery"},
            format="multipart",
        )
        self.assertEqual(res_up.status_code, 201)
        vid_id = res_up.json()["message"]["id"]

        res_dl = self.client_b.get(
            f"/api/auth/conversations/{self.conv.id}/messages/{vid_id}/video/?download=1"
        )
        self.assertEqual(res_dl.status_code, 200)
        self.assertIn("attachment;", res_dl["Content-Disposition"])
        self.assertIn(f"lynqo_video_{vid_id}.mp4", res_dl["Content-Disposition"])

        # Non-participant blocked
        res_unauth = self.client_c.get(
            f"/api/auth/conversations/{self.conv.id}/messages/{vid_id}/video/?download=1"
        )
        self.assertEqual(res_unauth.status_code, 403)
