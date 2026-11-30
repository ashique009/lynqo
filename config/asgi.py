import os
import django

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')
django.setup()

from django.core.asgi import get_asgi_application
django_asgi_app = get_asgi_application()

from channels.routing import ProtocolTypeRouter, URLRouter
import accounts.routing
import games.routing

application = ProtocolTypeRouter({
    "http": django_asgi_app,
    "websocket": URLRouter(accounts.routing.websocket_urlpatterns + games.routing.websocket_urlpatterns),
})
