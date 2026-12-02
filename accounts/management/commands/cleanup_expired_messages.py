import fcntl
import logging
import os
from datetime import timedelta

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.conf import settings
from django.core.cache import cache
from django.core.management.base import BaseCommand
from django.db import connection, transaction
from django.db.models import Count, Q, Sum
from django.utils import timezone

from accounts.models import (
    MESSAGE_RETENTION_HOURS,
    Conversation,
    Message,
    PendingMediaUpload,
    is_retention_filtering_enabled,
)

logger = logging.getLogger(__name__)

ADVISORY_LOCK_KEY = 48484801
LOCKFILE_PATH = "/tmp/lynqo_cleanup_expired_messages.lock"


def _infer_image_delivery_type(storage_id):
    if "lynqo_chat_auth" in storage_id or "_auth" in storage_id or "auth_" in storage_id:
        return "authenticated"
    if storage_id.startswith("lynqo_chat/"):
        return "upload"
    return "authenticated"


def _destroy_cloudinary_asset(public_id, resource_type, delivery_type):
    import cloudinary.uploader

    res = cloudinary.uploader.destroy(
        public_id,
        resource_type=resource_type,
        type=delivery_type,
        invalidate=True,
    )
    if isinstance(res, dict):
        result = str(res.get("result") or "").lower()
        if result in ("ok", "not found", ""):
            return True
    return True


class Command(BaseCommand):
    help = "Permanently deletes messages older than 48 hours and their private media assets."

    def add_arguments(self, parser):
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Report affected message counts, media counts, and estimated storage recovery without deleting.",
        )
        parser.add_argument(
            "--batch-size",
            type=int,
            default=200,
            help="Number of expired messages to process per batch (default: 200).",
        )
        parser.add_argument(
            "--hours",
            type=int,
            default=MESSAGE_RETENTION_HOURS,
            help=f"Retention window in hours (default: {MESSAGE_RETENTION_HOURS}).",
        )
        parser.add_argument(
            "--max-batches",
            type=int,
            default=0,
            help="Optional maximum number of batches per run (0 = unlimited).",
        )

    def handle(self, *args, **options):
        dry_run = options["dry_run"]
        batch_size = max(1, min(int(options["batch_size"] or 200), 1000))
        hours = max(1, int(options["hours"] or MESSAGE_RETENTION_HOURS))
        max_batches = max(0, int(options["max_batches"] or 0))
        cutoff = timezone.now() - timedelta(hours=hours)

        if dry_run:
            return self._run_dry_run(cutoff, hours)

        if not is_retention_filtering_enabled():
            self.stdout.write(
                self.style.WARNING(
                    "MESSAGE_RETENTION_FILTER_ENABLED is False. Refusing permanent cleanup while retention filtering is disabled."
                )
            )
            return

        lock_ctx = self._acquire_lock()
        if not lock_ctx["acquired"]:
            self.stdout.write(self.style.WARNING("Another cleanup_expired_messages execution is already running. Skipping."))
            return

        try:
            self._run_cleanup(cutoff, batch_size, max_batches)
        finally:
            self._release_lock(lock_ctx)

    def _acquire_lock(self):
        if connection.vendor == "postgresql":
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_try_advisory_lock(%s)", [ADVISORY_LOCK_KEY])
                row = cursor.fetchone()
                return {"type": "pg", "acquired": bool(row and row[0]), "fh": None}

        fh = open(LOCKFILE_PATH, "w")
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return {"type": "flock", "acquired": True, "fh": fh}
        except BlockingIOError:
            fh.close()
            return {"type": "flock", "acquired": False, "fh": None}

    def _release_lock(self, lock_ctx):
        if lock_ctx.get("type") == "pg":
            try:
                with connection.cursor() as cursor:
                    cursor.execute("SELECT pg_advisory_unlock(%s)", [ADVISORY_LOCK_KEY])
            except Exception as err:
                logger.warning("Failed to release PostgreSQL advisory lock: %s", err)
        elif lock_ctx.get("fh"):
            try:
                fcntl.flock(lock_ctx["fh"].fileno(), fcntl.LOCK_UN)
                lock_ctx["fh"].close()
            except Exception:
                pass

    def _run_dry_run(self, cutoff, hours):
        expired_qs = Message.objects.filter(created_at__lte=cutoff)
        total = expired_qs.count()
        by_type = {
            row["message_type"]: row["c"]
            for row in expired_qs.values("message_type").annotate(c=Count("id"))
        }
        agg = expired_qs.aggregate(
            total_bytes=Sum("file_size"),
            audio_assets=Count("id", filter=Q(audio_storage_id__isnull=False) | ~Q(audio_file="")),
            image_assets=Count("id", filter=Q(image_storage_id__isnull=False) | ~Q(image_file="")),
            image_thumbs=Count("id", filter=Q(image_thumbnail_id__isnull=False) | ~Q(image_thumbnail="")),
            video_assets=Count("id", filter=Q(video_storage_id__isnull=False) | ~Q(video_file="")),
            video_thumbs=Count("id", filter=Q(video_thumbnail_id__isnull=False) | ~Q(video_thumbnail="")),
        )
        total_bytes = int(agg["total_bytes"] or 0)
        total_mb = round(total_bytes / (1024 * 1024), 2)
        media_count = (
            int(agg["audio_assets"] or 0)
            + int(agg["image_assets"] or 0)
            + int(agg["image_thumbs"] or 0)
            + int(agg["video_assets"] or 0)
            + int(agg["video_thumbs"] or 0)
        )

        self.stdout.write(self.style.NOTICE(f"=== LYNQO {hours}h Message Retention Dry Run ==="))
        self.stdout.write(f"Cutoff timestamp (UTC): {cutoff.isoformat()}")
        self.stdout.write(f"Expired messages total: {total}")
        self.stdout.write(
            "By type: "
            f"text={by_type.get('text', 0)}, "
            f"image={by_type.get('image', 0)}, "
            f"voice={by_type.get('voice', 0)}, "
            f"video={by_type.get('video', 0)}, "
            f"gift={by_type.get('gift', 0)}"
        )
        self.stdout.write(
            f"Media assets total: {media_count} "
            f"(audio={agg['audio_assets']}, images={agg['image_assets']}, "
            f"image_thumbs={agg['image_thumbs']}, videos={agg['video_assets']}, "
            f"video_thumbs={agg['video_thumbs']})"
        )
        self.stdout.write(f"Estimated storage recovery: {total_bytes} bytes ({total_mb} MB)")

    def _is_asset_referenced_by_valid_message(self, field_name, value, cutoff):
        if not value:
            return False
        return Message.objects.filter(
            **{field_name: value},
            created_at__gt=cutoff,
        ).exists()

    def _run_cleanup(self, cutoff, batch_size, max_batches):
        c_cloud = getattr(settings, "CLOUDINARY_CLOUD_NAME", None)
        c_key = getattr(settings, "CLOUDINARY_API_KEY", None)
        c_secret = getattr(settings, "CLOUDINARY_API_SECRET", None)
        has_cloudinary = bool(c_cloud and c_key and c_secret)

        deleted_total = 0
        media_deleted = 0
        media_failed = 0
        failed_msg_ids = set()
        batch_num = 0

        while True:
            if max_batches and batch_num >= max_batches:
                break

            qs = Message.objects.filter(created_at__lte=cutoff)
            if failed_msg_ids:
                qs = qs.exclude(id__in=failed_msg_ids)
            batch = list(qs.order_by("created_at", "id")[:batch_size])
            if not batch:
                break

            batch_num += 1
            deletable_ids = []
            affected_convs = {}

            for msg in batch:
                msg_media_ok = True

                # 1. Cloudinary asset cleanup (never delete if referenced by a valid non-expired message)
                if has_cloudinary:
                    assets_to_destroy = []
                    if msg.audio_storage_id and not msg.audio_storage_id.startswith("voice_messages/"):
                        assets_to_destroy.append(("audio_storage_id", msg.audio_storage_id, "video", "authenticated"))
                    if msg.image_storage_id and not msg.image_storage_id.startswith("chat_images/") and not os.path.exists(str(msg.image_storage_id)):
                        assets_to_destroy.append(("image_storage_id", msg.image_storage_id, "image", _infer_image_delivery_type(msg.image_storage_id)))
                    if msg.image_thumbnail_id and not msg.image_thumbnail_id.startswith("chat_thumbnails/") and not os.path.exists(str(msg.image_thumbnail_id)):
                        assets_to_destroy.append(("image_thumbnail_id", msg.image_thumbnail_id, "image", _infer_image_delivery_type(msg.image_thumbnail_id)))
                    if msg.video_storage_id and not msg.video_storage_id.startswith("chat_videos/"):
                        assets_to_destroy.append(("video_storage_id", msg.video_storage_id, "video", "authenticated"))
                    if msg.video_thumbnail_id and not msg.video_thumbnail_id.startswith("chat_video_thumbnails/"):
                        assets_to_destroy.append(("video_thumbnail_id", msg.video_thumbnail_id, "image", "authenticated"))

                    for field_name, public_id, res_type, del_type in assets_to_destroy:
                        if self._is_asset_referenced_by_valid_message(field_name, public_id, cutoff):
                            continue
                        try:
                            _destroy_cloudinary_asset(public_id, res_type, del_type)
                            media_deleted += 1
                        except Exception as err:
                            logger.warning(
                                "Failed to destroy Cloudinary asset %s (%s) for msg %s: %s",
                                public_id, res_type, msg.id, err,
                            )
                            msg_media_ok = False
                            media_failed += 1

                if not msg_media_ok:
                    # Keep DB record so asset references are preserved for safe retry on next run
                    failed_msg_ids.add(msg.id)
                    continue

                # 2. Local FileField cleanup (only if not referenced by a valid message)
                for field_name in ("audio_file", "image_file", "image_thumbnail", "video_file", "video_thumbnail"):
                    field_val = getattr(msg, field_name, None)
                    if field_val and getattr(field_val, "name", None):
                        if not self._is_asset_referenced_by_valid_message(field_name, field_val.name, cutoff):
                            try:
                                field_val.delete(save=False)
                            except Exception:
                                pass

                # 3. Invalidate cached signed URLs
                cache.delete(f"voice_signed_url:{msg.id}")
                cache.delete(f"image_signed_url:{msg.id}:0")
                cache.delete(f"image_signed_url:{msg.id}:1")
                cache.delete(f"video_signed_url:{msg.id}:0")
                cache.delete(f"video_signed_url:{msg.id}:1")

                deletable_ids.append(msg.id)
                affected_convs.setdefault(msg.conversation_id, []).append(msg.id)

            if deletable_ids:
                with transaction.atomic():
                    Message.objects.filter(id__in=deletable_ids).delete()
                deleted_total += len(deletable_ids)
                self._broadcast_expirations(affected_convs, cutoff)

        self.stdout.write(
            self.style.SUCCESS(
                f"Cleanup complete: deleted_messages={deleted_total}, "
                f"cloudinary_assets_deleted={media_deleted}, "
                f"failed_media_retries_pending={media_failed}"
            )
        )
        self._cleanup_abandoned_uploads(has_cloudinary)

    def _cleanup_abandoned_uploads(self, has_cloudinary):
        abandoned_cutoff = timezone.now() - timedelta(hours=6)
        cleaned = 0
        with transaction.atomic():
            abandoned = list(
                PendingMediaUpload.objects.select_for_update(skip_locked=True)
                .filter(created_at__lte=abandoned_cutoff)
                .order_by("created_at", "id")[:200]
            )
            for pending in abandoned:
                # Re-verify inside lock that upload was not completed into a Message
                if Message.objects.filter(video_storage_id=pending.video_public_id).exists():
                    pending.delete()
                    continue
                ok = True
                if has_cloudinary:
                    if pending.video_public_id:
                        try:
                            _destroy_cloudinary_asset(pending.video_public_id, "video", "authenticated")
                        except Exception as err:
                            logger.warning("Failed to destroy abandoned video %s: %s", pending.video_public_id, err)
                            ok = False
                    if ok and pending.thumb_public_id and not Message.objects.filter(video_thumbnail_id=pending.thumb_public_id).exists():
                        try:
                            _destroy_cloudinary_asset(pending.thumb_public_id, "image", "authenticated")
                        except Exception as err:
                            logger.warning("Failed to destroy abandoned thumb %s: %s", pending.thumb_public_id, err)
                            ok = False
                if ok:
                    pending.delete()
                    cleaned += 1
        if cleaned:
            self.stdout.write(self.style.SUCCESS(f"Abandoned uploads cleaned: {cleaned}"))

    def _broadcast_expirations(self, affected_convs, cutoff):
        channel_layer = get_channel_layer()
        if not channel_layer:
            return
        convs = Conversation.objects.filter(id__in=affected_convs.keys()).only(
            "id", "participant_1_id", "participant_2_id"
        )
        expired_iso = cutoff.isoformat()
        for conv in convs:
            event = {
                "type": "broadcast_messages_expired",
                "conversation_id": conv.id,
                "expired_before": expired_iso,
                "expired_message_ids": affected_convs.get(conv.id, []),
            }
            try:
                async_to_sync(channel_layer.group_send)(f"conv_{conv.id}", event)
                async_to_sync(channel_layer.group_send)(f"user_{conv.participant_1_id}", event)
                async_to_sync(channel_layer.group_send)(f"user_{conv.participant_2_id}", event)
            except Exception as err:
                logger.debug("WS expiration broadcast skipped: %s", err)
