import asyncio
import logging
import os
import django

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')
django.setup()

from django.conf import settings
from django.core.asgi import get_asgi_application
from django.core.management import call_command

django_asgi_app = get_asgi_application()

from channels.routing import ProtocolTypeRouter, URLRouter
import accounts.routing
import games.routing

logger = logging.getLogger(__name__)

_base_application = ProtocolTypeRouter({
    "http": django_asgi_app,
    "websocket": URLRouter(accounts.routing.websocket_urlpatterns + games.routing.websocket_urlpatterns),
})

_cleanup_task = None


async def _retention_cleanup_loop():
    interval = max(60, int(getattr(settings, 'MESSAGE_RETENTION_INTERVAL_SECONDS', 300)))
    await asyncio.sleep(30)
    while True:
        try:
            await asyncio.to_thread(call_command, 'cleanup_expired_messages')
        except Exception as exc:
            logger.warning("In-process retention cleanup iteration failed: %s", exc)
        await asyncio.sleep(interval)


async def application(scope, receive, send):
    global _cleanup_task
    if (
        _cleanup_task is None
        and getattr(settings, 'MESSAGE_RETENTION_FILTER_ENABLED', False)
        and getattr(settings, 'ENABLE_MESSAGE_RETENTION_CLEANUP', False)
    ):
        _cleanup_task = asyncio.create_task(_retention_cleanup_loop())
    return await _base_application(scope, receive, send)
