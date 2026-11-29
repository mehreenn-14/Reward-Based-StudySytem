-- Personal Wall Notes (PRD BR-023, ADR-007); owned exclusively by WallNoteService.
CREATE TABLE wall_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES user_profiles(id),
  text TEXT NOT NULL CHECK (char_length(btrim(text)) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX wall_notes_user_created_idx
  ON wall_notes (user_id, created_at DESC, id DESC);
