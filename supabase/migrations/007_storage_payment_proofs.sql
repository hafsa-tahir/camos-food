-- ============================================================
-- 007_storage_payment_proofs.sql
-- PRIVATE bucket for JazzCash payment screenshots.
--
-- * public = false              -> no public URLs
-- * no storage.objects policies -> anon / authenticated can neither read nor write objects directly
-- * all access goes through the Next.js server (service role) which verifies ownership, and
--   admins view proofs through short-lived signed URLs minted after requireAdmin().
--
-- Run in the Supabase SQL editor (storage schema exists only on Supabase).
-- Does not touch any other bucket.
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('payment-proofs', 'payment-proofs', FALSE, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
SET public = FALSE,
    file_size_limit = 5242880,
    allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp'];

-- Verify (should return public = false and zero policies mentioning this bucket):
--   SELECT id, public FROM storage.buckets WHERE id = 'payment-proofs';
--   SELECT policyname, qual FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects';

