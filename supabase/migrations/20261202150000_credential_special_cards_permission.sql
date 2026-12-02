ALTER TABLE public.acho_room_creation_codes
  ADD COLUMN IF NOT EXISTS special_cards_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.acho_room_creation_codes.special_cards_enabled IS
  'Whether rooms created with this credential are authorized to use the special skills and effect cards system. Existing rooms keep their own ww_rooms.special_cards_enabled snapshot.';
