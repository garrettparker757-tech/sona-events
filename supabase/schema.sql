-- Reference copy of the Sona Events database (applied to Supabase as migration "sona_events_initial_schema").
-- Tables: staff (allowlist), events, orders, order_photos. Storage bucket: uploads (private, JPEG only, 3 MB limit).
-- Guests never touch the tables directly: they call get_event() and submit_order().
-- Staff access is granted by is_staff(): a signed-in, email-confirmed user whose email is in public.staff.
--
-- To add a staff member:   insert into public.staff (email) values ('name@example.com');
-- To remove one:           delete from public.staff where email = 'name@example.com';
--
-- The full definitions live in the Supabase project under Database > Migrations.
--
-- Later changes (also under Database > Migrations):
--  * submit_order is safe to retry and accepts an optional guest note (orders.note).
--  * event_upload_paths() lists an event's uploaded photos so the staff page can delete them.
--  * Sign-ups are closed: a trigger on auth.users only lets an account be created for an email in public.staff.
--    To add staff: insert the email into public.staff first, then add the user in Supabase.
--  * order_photos keeps how each photo is framed (crop_zoom, crop_x, crop_y). Guests send the whole
--    photo, and staff can re-frame it from the staff page without the guest re-sending anything.
--  * orders.paid_at / paid_amount record payment taken at the table (set from the staff page).
--  * Special events: events.kind ('market' or 'private'), events.show_prices, and an overlay picture
--    (events.overlay_path in the public "overlays" bucket, plus overlay_scale / overlay_x / overlay_y,
--    measured on the front of the magnet). Up to 100 magnets per order (events.max_magnets, order_photos.qty).
--  * Two staff devices: order_photos.claimed_at / claimed_by reserve magnets for the sheet one device is
--    printing (claim_photos / release_photos, a reservation lasts 5 minutes unless renewed). orders,
--    order_photos and events are in the supabase_realtime publication so staff pages update at once.
--  * Print sheets are saved to the private "sheets" bucket (PDF only, staff only) and opened through a
--    link that lasts 12 hours, so a phone can open them in a new tab. They are removed with the photos.
--  * Tips: a single-magnet order offers No tip / $1 / $2 / $3 on the order page and the tip is added to the
--    Square price (Square's own tip screen is off for it); bigger orders use Square's tip screen.
--    Table signs are made into a one-page Letter PDF the same way (sign.html drawn out of sight, then
--    saved under the event's folder, or under signs/ where they are cleared after two days).
--  * order_photos.crop_fit: the whole photo sits on the front with white filling the rest, instead of a
--    square crop. fit_zoom / fit_x / fit_y zoom and move a fitted photo and are kept apart from the
--    square crop (crop_zoom / crop_x / crop_y), so switching between the two loses neither.
--  * Online payment (Square): events.pay_online; orders.pay_status ('pending' holds an order back from
--    printing until paid; 'failed' and 'table' let it print), pay_url, pay_amount, square_order_id,
--    square_payment_id. The "square" edge function (supabase/functions/square) makes the checkout page,
--    checks payment, and receives Square's payment.updated webhook. Its secrets live in Supabase:
--    SQUARE_ACCESS_TOKEN, SQUARE_WEBHOOK_SIGNATURE_KEY (optional SQUARE_LOCATION_ID, SQUARE_ENV=sandbox).
--    Prices in that function must match config.js.
--  * Square credentials live in private.app_secrets (schema not exposed; read/written only through
--    get_app_secret / set_app_secret, which only the service role may call). The square function
--    creates its own payment.updated webhook subscription and stores the signature key there.

-- Adding photos to an order already sent (migration add_photos_to_unpaid_order):
--   orders.pay_link_id, orders.replaced_square_orders text[]
--   order_cart(order) -> order_no, magnets, guest_name, can_add (not paid, not printed or being printed, not ready)
--   add_to_order(order, photos) -> order_no, magnets. Same checks as submit_order, counted against max_magnets
--   for the whole order. Clears the payment page so a new one is made for the new total; the old Square
--   order id is kept in replaced_square_orders so a payment on it is still matched (the square function
--   also cancels the old payment page).

-- Free events (migration free_events): events.free. A trigger keeps show_prices and pay_online off when free;
-- get_event returns free, and prices/payment as off for a free event. The guest page says the magnets are free.

-- Per-photo overlay placement (migration per_photo_overlay_position): order_photos.ov_scale / ov_x / ov_y,
-- empty = the event's placement. Saved by submit_order, staff_submit_order and add_to_order (photo_num keeps
-- them within 0.1-2 for size and -0.5-1.5 for position); used for previews and print sheets.
-- order_photos.ov_off (migration per_photo_overlay_off): the guest took the overlay off this photo; it prints without it.
-- events.print_with (migration events_print_with): two events share print sheets; the staff page pairs them both ways.

-- Pay first (events with online payment only): a guest's order is held back from printing until it is paid,
-- online through Square (pay_status 'pending' until the webhook marks it paid) or at the table in cash, where
-- staff tap Mark paid (paid_at). Guests who pay cash send the order from "Paying with cash?" and it waits the
-- same way. Staff can still print one anyway (pay_status 'table'). Enforced on the staff page; free events
-- and events without online payment never hold orders.

-- Photo booth events (migration events_photo_booth): events.booth boolean not null default false, returned by
-- get_event(slug) as "booth". On these events the order page opens its own camera (square frame with the
-- event's overlay, flash, flip, retake, adjust) and guests cannot pick photos from their phone's library.
-- With max_magnets = 1 the guest flow is two steps (photo, name) unless they pay online. The staff page shows
-- one slim row per order, rings when a full sheet is ready instead of on every order, and can tell every
-- printed order it is ready in one tap. Staff ordering for a guest (/admin/order/<slug>) still uploads photos.
alter table public.events add column if not exists booth boolean not null default false;
-- Booth extras (page only, no database change): the last page has no order number (pickup is by name), no way to
-- start another order, and a Save my photo button; a phone that already ordered sees that order instead of the
-- camera for 12 hours (unless staff removed the order). Staff print full sheets: the bell rings only for a full
-- sheet and its button prints it; a part sheet asks first.
-- Booth events now ask first: "Take a photo now" (the in-page camera) or "Choose from my phone" (photo library).
-- Still one photo per order when max_magnets = 1, one order per guest, no order numbers for guests.
-- Booth group copies and planned total (migration booth_group_copies_and_planned_total):
--   On a booth event with max_magnets = 1 the guest says how many people are in the photo (1 to 10) and that
--   many copies are ordered; submit_order allows up to 10 copies per photo on booth events. Staff can set more.
--   events.planned (optional): magnets planned for the event. Nothing is blocked; the staff page shows claimed
--   against the plan, how far over, and tags orders past the cutoff "Over plan".
alter table public.events add column if not exists planned integer;
-- Frame overlays (page only): importing a frame-style overlay (solid border all round, see-through middle) trims
-- any empty margin outside the border so it fits the front edge to edge at scale 1, and an overlay that reaches the
-- front's edge has its outermost edge stretched into the wrap zone on print sheets.
-- Lock the overlay (migration events_overlay_locked): events.overlay_locked boolean not null default true, returned by
-- get_event. When on, guests only move and zoom their photo; the trigger order_photos_overlay_lock clears ov_scale,
-- ov_x, ov_y and ov_off on photos inserted for guest orders, so every magnet uses the event's placement. Staff orders
-- and staff fixes are untouched. Events made before 2026-12-13 were set to false.
alter table public.events add column if not exists overlay_locked boolean not null default true;
-- Photo quality (Dec 13): guests upload up to 3000 px on the long side at JPEG 0.92 (phones edit a 1600 px copy);
-- the uploads bucket allows 10 MB per file. Print sheets are drawn at 360 pixels per inch, JPEG 0.95.

-- 2026-12-14 events_plan_count_from: events.plan_from timestamptz (null = count every order).
-- The staff page's "magnets claimed" counter counts only orders created at or after it, so test
-- orders sent before the event stop counting. Set by "Reset count to 0", cleared by "Count all orders again".
alter table public.events add column if not exists plan_from timestamptz;

-- 2026-12-14 events_booth_per_phone: events.per_phone (1-10, default 1). On photo booth events a phone may make
-- this many magnets (one order each); after each one the guest sees "Make another magnet" while under the limit
-- and while the event is under its planned total (a first magnet is always allowed). Counted on the phone.
-- get_event now also returns per_phone, planned and claimed (magnets since plan_from).
alter table public.events add column if not exists per_phone integer not null default 1;

-- 2026-12-14 print_log_sheet_path_and_names: print_log.path (the PDF in the sheets bucket) and print_log.names
-- (orders on the sheet), for Print history on the staff page. Sheets are now kept two weeks.
alter table public.print_log add column if not exists path text;
alter table public.print_log add column if not exists names text;

-- 2026-12-15 print_log_device_label: print_log.device_label (e.g. 'iPad c002'), shown by Reprint last sheet,
-- which now offers the newest sheet printed at the event on any device (checked again when tapped).
alter table public.print_log add column if not exists device_label text;

-- 2026-12-21 events_home_orders: events.home, an event only staff add orders to (no QR code, payment or reminders
-- on the staff page).
alter table public.events add column if not exists home boolean not null default false;

-- 2026-12-22 (page only, no database change): Home orders have "+ Add photos" on every order. The page inserts into
-- order_photos and sets the order back to 'new' as signed-in staff (policies staff_all_order_photos / staff_all_orders);
-- add_to_order stays the customers' way in and still refuses staff-made, paid or printed orders.

-- 2026-12-22 print_settings_brighten: one row shared by every staff device. lift 0 = off, 1 to 8 = how much dark photos
-- are brightened on print sheets (common.js, brighten).
create table public.print_settings (
  id smallint primary key default 1 check (id = 1),
  lift smallint not null default 0 check (lift between 0 and 8),
  updated_at timestamptz not null default now()
);
alter table public.print_settings enable row level security;
revoke all on public.print_settings from anon, authenticated;
grant select, update on public.print_settings to authenticated;
create policy staff_read_print_settings on public.print_settings for select to authenticated using ((select public.is_staff()));
create policy staff_change_print_settings on public.print_settings for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));
insert into public.print_settings (id) values (1);
