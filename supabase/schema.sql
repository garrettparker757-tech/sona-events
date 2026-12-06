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

-- Guests paying at the table on an online-payment event (migration guest_pay_at_table):
--   A new order that the guest sends with "Cash or card at the table" never gets a Square page, so
--   pay_status stays empty and it prints like any unpaid order (staff tap Mark paid).
--   pay_at_table(order) -> boolean takes an order that is waiting for its online payment
--   (pay_status 'pending') off it: pay_status 'table', the old Square order is kept in
--   replaced_square_orders so a payment that still arrives on it counts. Used after adding photos
--   to a pending order, and by "Pay at the table instead" after coming back from Square unpaid.
create or replace function public.pay_at_table(p_order_id uuid) returns boolean language plpgsql security definer set search_path to '' as $$
declare v public.orders%rowtype;
begin
  if p_order_id is null then raise exception 'BAD_ORDER'; end if;
  select * into v from public.orders where id = p_order_id for update;
  if not found then raise exception 'BAD_ORDER'; end if;
  if v.paid_at is not null or coalesce(v.pay_status, '') = 'paid' then return false; end if;
  update public.orders o set pay_status = 'table', pay_url = null, pay_amount = null, pay_link_id = null,
    replaced_square_orders = case when o.square_order_id is not null then o.replaced_square_orders || o.square_order_id else o.replaced_square_orders end,
    square_order_id = null
  where o.id = p_order_id and o.paid_at is null;
  return true;
end; $$;
revoke all on function public.pay_at_table(uuid) from public;
grant execute on function public.pay_at_table(uuid) to anon, authenticated;
