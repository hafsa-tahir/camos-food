-- ============================================================
-- storage-policy-preflight.sql (READ-ONLY: only SELECT statements)
-- Run in the Supabase SQL Editor on STAGING (and before production go-live).
--
-- Why this exists:
--   Making `payment-proofs` a private bucket (public = false) does NOT guarantee
--   that an existing broad policy on `storage.objects` (e.g. USING (true), or
--   auth.role() = 'authenticated' without a bucket_id = '<other-bucket>' guard)
--   cannot grant direct read/write access to `payment-proofs`!
--
-- Do NOT delete policies belonging to unrelated buckets without reviewing them.
-- Instead, ensure every policy on storage.objects explicitly scopes to its own
-- bucket_id (e.g. bucket_id = 'menu-images') and NEVER matches 'payment-proofs'.
-- ============================================================

-- 1. Confirm bucket configuration (expect public = false, size <= 5242880, image MIME types only)
SELECT id, name, public, file_size_limit, allowed_mime_types
FROM storage.buckets
WHERE id = 'payment-proofs';

-- 2. Inspect ALL policies on storage.objects (not just ones naming 'payment-proofs'!)
--    Any row flagged 'REVIEW: may match payment-proofs' MUST be scoped to its intended bucket
--    before going live.
SELECT
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check,
  CASE
    WHEN COALESCE(qual, '') ILIKE '%payment-proofs%' OR COALESCE(with_check, '') ILIKE '%payment-proofs%'
      THEN 'REVIEW: explicitly mentions payment-proofs (should have ZERO policies)'
    WHEN COALESCE(qual, '') NOT ILIKE '%bucket_id%' AND COALESCE(with_check, '') NOT ILIKE '%bucket_id%'
      THEN 'REVIEW: broad policy without bucket_id guard (may expose payment-proofs!)'
    ELSE 'scoped to another bucket (verify expression)'
  END AS security_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
ORDER BY security_check, policyname;

-- 3. Check RLS is enabled on storage.objects and storage.buckets
SELECT c.relname, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'storage' AND c.relname IN ('objects', 'buckets');

-- 4. Check table-level privileges on storage.objects for anon / authenticated
SELECT grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'storage' AND table_name = 'objects'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated')
ORDER BY grantee, privilege_type;

