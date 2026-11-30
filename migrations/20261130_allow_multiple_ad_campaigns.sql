-- Allow multiple sponsored-ad campaigns per domain listing.
-- Historical campaigns remain intact; application code prevents concurrent active campaigns.
ALTER TABLE public.ad_requests DROP CONSTRAINT IF EXISTS ad_requests_listing_id_key;
