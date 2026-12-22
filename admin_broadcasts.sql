-- سجل الإشعارات العامة المرسلة من لوحة الإدارة + حماية محاولات تسجيل دخول الإدارة
-- شغّل هذا الملف مرة واحدة في Supabase SQL Editor.
-- كلا الجدولين بلا سياسات RLS: الوصول يتم حصراً عبر مفتاح service role من الخادم.

CREATE TABLE IF NOT EXISTS public.admin_broadcasts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    broadcast_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    audience TEXT NOT NULL CHECK (audience IN ('drivers', 'passengers')),
    targeted INTEGER NOT NULL DEFAULT 0,
    sent_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    pruned_count INTEGER NOT NULL DEFAULT 0,
    sent_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_broadcasts_created_at
    ON public.admin_broadcasts (created_at DESC);

CREATE TABLE IF NOT EXISTS public.admin_login_attempts (
    id BIGSERIAL PRIMARY KEY,
    ip_hash TEXT NOT NULL,
    success BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_lookup
    ON public.admin_login_attempts (ip_hash, created_at DESC);

ALTER TABLE public.admin_broadcasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_login_attempts ENABLE ROW LEVEL SECURITY;

-- تنظيف اختياري للمحاولات القديمة (يمكن تشغيله يدوياً أو بجدولة):
-- DELETE FROM public.admin_login_attempts WHERE created_at < NOW() - INTERVAL '7 days';
