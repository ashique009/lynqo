import logging
import re
import time
from urllib.parse import urlparse
from django.contrib import admin
from django.urls import path, include, re_path
from django.conf import settings
from django.views.static import serve
from django.http import JsonResponse, FileResponse

logger = logging.getLogger('lynqo.health')


def _is_authorized_staff(request):
    """Verify staff/admin identity via session cookie, DRF Token, or active ProfileSession."""
    user = getattr(request, 'user', None)
    if user and getattr(user, 'is_authenticated', False) and getattr(user, 'is_staff', False):
        return True
    auth_header = request.META.get('HTTP_AUTHORIZATION', '')
    if not auth_header:
        return False
    parts = auth_header.split(None, 1)
    if len(parts) != 2:
        return False
    scheme, token_key = parts[0].lower(), parts[1].strip()
    if scheme == 'bearer':
        try:
            from accounts.models import ProfileSession
            sess = ProfileSession.objects.select_related('user').filter(token=token_key, is_active=True).first()
            return bool(sess and sess.user and sess.user.is_staff and not sess.user.is_banned)
        except Exception:
            return False
    if scheme == 'token':
        try:
            from rest_framework.authtoken.models import Token
            tok = Token.objects.select_related('user').filter(key=token_key).first()
            return bool(tok and tok.user and tok.user.is_staff)
        except Exception:
            return False
    return False


def _describe_host(raw_host, raw_url=''):
    """Return non-sensitive locality/provider/region metadata without exposing hosts or credentials."""
    target = (raw_host or '').strip().lower()
    if not target and raw_url:
        try:
            target = (urlparse(raw_url).hostname or '').lower()
        except Exception:
            target = ''
    if not target:
        return {'locality': 'none', 'provider': 'none'}
    if (
        target in ('localhost', '127.0.0.1', '::1', 'db', 'postgres', 'redis')
        or '.' not in target
        or target.startswith(('10.', '192.168.'))
        or bool(re.match(r'^172\.(1[6-9]|2\d|3[01])\.', target))
    ):
        return {'locality': 'local', 'provider': 'self-hosted'}
    provider = 'external'
    region = None
    if 'neon.tech' in target:
        provider = 'neon'
        m = re.search(r'\.([a-z]{2}-[a-z]+-\d)\.(?:aws|azure)\.neon\.tech$', target)
        if m:
            region = m.group(1)
    elif 'upstash.io' in target:
        provider = 'upstash'
        m = re.search(r'^(?:[a-z0-9-]+-)?([a-z]{2}-[a-z]+-\d)\.upstash\.io$', target)
        if m:
            region = m.group(1)
    elif 'render.com' in target:
        provider = 'render'
    elif 'supabase' in target:
        provider = 'supabase'
    elif 'amazonaws.com' in target:
        provider = 'aws'
        m = re.search(r'\.([a-z]{2}-[a-z]+-\d)\.', target)
        if m:
            region = m.group(1)
    info = {'locality': 'external', 'provider': provider}
    if region:
        info['region'] = region
    return info


def health_check(request):
    db_ok = True
    db_first_ms = None
    db_ms = None
    db_cfg = settings.DATABASES.get('default', {})
    try:
        from django.db import connection
        t0 = time.perf_counter()
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
        db_first_ms = round((time.perf_counter() - t0) * 1000, 2)
        t1 = time.perf_counter()
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
        db_ms = round((time.perf_counter() - t1) * 1000, 2)
    except Exception:
        db_ok = False

    redis_ok = True
    redis_ms = None
    try:
        from django.core.cache import cache
        t0 = time.perf_counter()
        cache.set('health_test', 1, 5)
        redis_ok = cache.get('health_test') == 1
        redis_ms = round((time.perf_counter() - t0) * 1000, 2)
    except Exception:
        redis_ok = False

    overall = db_ok
    status_code = 200 if overall else 503
    db_loc = _describe_host(db_cfg.get('HOST', ''))
    redis_loc = _describe_host('', getattr(settings, 'REDIS_URL', '') or '')
    channel_backend = settings.CHANNEL_LAYERS.get('default', {}).get('BACKEND', '').rsplit('.', 1)[-1]

    logger.info(
        "health_check status=%s db=%s db_first_ms=%s db_ms=%s db_locality=%s cache=%s redis_ms=%s redis_locality=%s channel=%s",
        'ok' if overall else 'degraded',
        'connected' if db_ok else 'error',
        db_first_ms,
        db_ms,
        db_loc.get('locality'),
        'connected' if redis_ok else 'degraded',
        redis_ms,
        redis_loc.get('locality'),
        channel_backend,
    )

    payload = {
        'status': 'ok' if overall else 'degraded',
        'app': 'LYNQO',
        'database': 'connected' if db_ok else 'error',
        'cache': 'connected' if redis_ok else 'degraded',
    }
    if _is_authorized_staff(request):
        payload.update({
            'db_first_ms': db_first_ms,
            'db_ms': db_ms,
            'db_location': db_loc,
            'redis_ms': redis_ms,
            'redis_location': redis_loc,
            'channel_layer': channel_backend,
        })
    return JsonResponse(payload, status=status_code)

def serve_spa(request):
    index_path = settings.BASE_DIR / 'frontend' / 'dist' / 'index.html'
    if index_path.exists():
        return FileResponse(open(index_path, 'rb'), content_type='text/html')
    return JsonResponse({'status': 'ok', 'message': 'LYNQO Backend Active. Frontend build not found.'})

urlpatterns = [
    path('admin/', admin.site.urls),
    path('health/', health_check),
    path('api/health/', health_check),
    path('api/auth/', include('accounts.urls')),
    path('api/games/', include('games.urls')),
    # Private media must be accessed through authenticated message endpoints.
    re_path(r'^assets/(?P<path>.*)$', serve, {'document_root': settings.BASE_DIR / 'frontend' / 'dist' / 'assets'}),
    re_path(r'^(?!api|admin|media|static|ws|health).*$', serve_spa),
]
