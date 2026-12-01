-- Turma passa a ser da modalidade, sem vínculo prévio com plano ou pacote.
-- Expedientes adjacentes cobrem o horário juntos, e o bloqueio informa o motivo.

ALTER TABLE appointments
  ADD COLUMN modality_id uuid,
  ALTER COLUMN service_id DROP NOT NULL,
  ADD CONSTRAINT appointments_modality_fk
    FOREIGN KEY (organization_id, modality_id) REFERENCES modalities (organization_id, id),
  ADD CONSTRAINT appointments_service_or_modality
    CHECK (
      (appointment_type = 'individual' AND service_id IS NOT NULL)
      OR (appointment_type = 'class' AND (service_id IS NOT NULL OR modality_id IS NOT NULL))
    );

ALTER TABLE schedule_grids
  ADD COLUMN modality_id uuid,
  ALTER COLUMN service_id DROP NOT NULL,
  ADD CONSTRAINT schedule_grids_modality_fk
    FOREIGN KEY (organization_id, modality_id) REFERENCES modalities (organization_id, id),
  ADD CONSTRAINT schedule_grids_service_or_modality
    CHECK (service_id IS NOT NULL OR modality_id IS NOT NULL);

CREATE FUNCTION appointment_availability_conflict(
  candidate_organization_id uuid,
  candidate_professional_id uuid,
  candidate_unit_id uuid,
  candidate_starts_at timestamptz,
  candidate_ends_at timestamptz
) RETURNS text
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  block_kind text;
  block_label text;
  block_start text;
  block_end text;
  covered boolean;
BEGIN
  SELECT blocked.kind,
         replace(COALESCE(blocked.label, ''), '|', ' '),
         CASE
           WHEN blocked.weekday IS NOT NULL THEN to_char(blocked.local_start_time, 'HH24:MI')
           ELSE to_char(blocked.starts_at AT TIME ZONE blocked.timezone, 'DD/MM/YYYY HH24:MI')
         END,
         CASE
           WHEN blocked.weekday IS NOT NULL THEN to_char(blocked.local_end_time, 'HH24:MI')
           ELSE to_char(blocked.ends_at AT TIME ZONE blocked.timezone, 'DD/MM/YYYY HH24:MI')
         END
    INTO block_kind, block_label, block_start, block_end
  FROM availability_rules blocked
  WHERE blocked.organization_id = candidate_organization_id
    AND blocked.professional_id = candidate_professional_id
    AND blocked.unit_id = candidate_unit_id
    AND blocked.active
    AND blocked.kind IN ('break', 'unavailable', 'vacation')
    AND (
      (
        blocked.weekday IS NOT NULL
        AND extract(isodow FROM candidate_starts_at AT TIME ZONE blocked.timezone) = blocked.weekday
        AND (candidate_starts_at AT TIME ZONE blocked.timezone)::date
            = (candidate_ends_at AT TIME ZONE blocked.timezone)::date
        AND (candidate_starts_at AT TIME ZONE blocked.timezone)::time < blocked.local_end_time
        AND (candidate_ends_at AT TIME ZONE blocked.timezone)::time > blocked.local_start_time
      )
      OR (
        blocked.starts_at IS NOT NULL
        AND tstzrange(candidate_starts_at, candidate_ends_at, '[)')
            && tstzrange(blocked.starts_at, blocked.ends_at, '[)')
      )
    )
  ORDER BY CASE blocked.kind WHEN 'vacation' THEN 1 WHEN 'unavailable' THEN 2 ELSE 3 END,
           blocked.local_start_time NULLS LAST, blocked.starts_at NULLS LAST
  LIMIT 1;

  IF block_kind IS NOT NULL THEN
    RETURN block_kind || '|' || block_label || '|' || block_start || '|' || block_end;
  END IF;

  covered := (
    WITH zones AS (
      SELECT DISTINCT timezone
      FROM availability_rules
      WHERE organization_id = candidate_organization_id
        AND professional_id = candidate_professional_id
        AND unit_id = candidate_unit_id
        AND active AND kind = 'working_hours' AND weekday IS NOT NULL
    ),
    spans AS (
      SELECT timezone,
             (candidate_starts_at AT TIME ZONE timezone) AS local_start,
             (candidate_ends_at AT TIME ZONE timezone) AS local_end
      FROM zones
    ),
    windows AS (
      SELECT span.timezone, available.local_start_time, available.local_end_time
      FROM spans span
      JOIN availability_rules available
        ON available.organization_id = candidate_organization_id
       AND available.professional_id = candidate_professional_id
       AND available.unit_id = candidate_unit_id
       AND available.active
       AND available.kind = 'working_hours'
       AND available.weekday IS NOT NULL
       AND available.timezone = span.timezone
       AND span.local_start::date = span.local_end::date
       AND extract(isodow FROM span.local_start) = available.weekday
       AND available.local_start_time < span.local_end::time
       AND available.local_end_time > span.local_start::time
    ),
    ordered AS (
      SELECT timezone, local_start_time, local_end_time,
             max(local_end_time) OVER (
               PARTITION BY timezone
               ORDER BY local_start_time, local_end_time
               ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
             ) AS prev_end
      FROM windows
    )
    SELECT EXISTS (
      SELECT 1 FROM spans span
      WHERE span.local_start::date = span.local_end::date
        AND EXISTS (
          SELECT 1 FROM windows opening
          WHERE opening.timezone = span.timezone
            AND opening.local_start_time <= span.local_start::time
        )
        AND EXISTS (
          SELECT 1 FROM windows opening
          WHERE opening.timezone = span.timezone
            AND opening.local_end_time >= span.local_end::time
        )
        AND NOT EXISTS (
          SELECT 1 FROM ordered gap
          WHERE gap.timezone = span.timezone
            AND gap.local_start_time > COALESCE(gap.prev_end, gap.local_start_time)
        )
    )
  );

  IF NOT covered THEN
    covered := EXISTS (
      SELECT 1 FROM availability_rules available
      WHERE available.organization_id = candidate_organization_id
        AND available.professional_id = candidate_professional_id
        AND available.unit_id = candidate_unit_id
        AND available.active
        AND available.kind = 'working_hours'
        AND available.starts_at IS NOT NULL
        AND candidate_starts_at >= available.starts_at
        AND candidate_ends_at <= available.ends_at
    );
  END IF;

  IF NOT covered THEN
    RETURN 'outside_working_hours|||';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION appointment_matches_availability(
  candidate_organization_id uuid,
  candidate_professional_id uuid,
  candidate_unit_id uuid,
  candidate_starts_at timestamptz,
  candidate_ends_at timestamptz
) RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT appointment_availability_conflict(
    candidate_organization_id,
    candidate_professional_id,
    candidate_unit_id,
    candidate_starts_at,
    candidate_ends_at
  ) IS NULL;
$$;

CREATE OR REPLACE FUNCTION validate_scheduled_appointment() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE availability_conflict text;
BEGIN
  IF NEW.status <> 'scheduled' THEN RETURN NEW; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM professionals
    WHERE organization_id = NEW.organization_id AND id = NEW.professional_id
      AND active AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'inactive professional resource' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM units
    WHERE organization_id = NEW.organization_id AND id = NEW.unit_id AND active
  ) THEN
    RAISE EXCEPTION 'inactive unit resource' USING ERRCODE = '23514';
  END IF;
  IF NEW.service_id IS NULL AND NEW.modality_id IS NULL THEN
    RAISE EXCEPTION 'missing class modality' USING ERRCODE = '23514';
  END IF;
  IF NEW.service_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM services service
    JOIN modalities modality
      ON modality.organization_id = service.organization_id AND modality.id = service.modality_id
    WHERE service.organization_id = NEW.organization_id AND service.id = NEW.service_id
      AND service.active AND modality.active
  ) THEN
    RAISE EXCEPTION 'inactive service resource' USING ERRCODE = '23514';
  END IF;
  IF NEW.modality_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM modalities
    WHERE organization_id = NEW.organization_id AND id = NEW.modality_id AND active
  ) THEN
    RAISE EXCEPTION 'inactive modality resource' USING ERRCODE = '23514';
  END IF;
  IF NEW.room_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM rooms
    WHERE organization_id = NEW.organization_id AND id = NEW.room_id
      AND unit_id = NEW.unit_id AND active
  ) THEN
    RAISE EXCEPTION 'room outside selected unit' USING ERRCODE = '23514';
  END IF;

  availability_conflict := appointment_availability_conflict(
    NEW.organization_id, NEW.professional_id, NEW.unit_id, NEW.starts_at, NEW.ends_at
  );
  IF availability_conflict IS NOT NULL THEN
    RAISE EXCEPTION 'appointment availability %', availability_conflict USING ERRCODE = '23P01';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM appointment_participants participant
    JOIN appointments other
      ON other.organization_id = participant.organization_id
     AND other.id = participant.appointment_id
    WHERE participant.organization_id = NEW.organization_id
      AND participant.appointment_id = NEW.id
      AND participant.status IN ('booked', 'confirmed', 'attended')
      AND other.status = 'scheduled'
      AND EXISTS (
        SELECT 1
        FROM appointment_participants conflicting_participant
        JOIN appointments conflicting
          ON conflicting.organization_id = conflicting_participant.organization_id
         AND conflicting.id = conflicting_participant.appointment_id
        WHERE conflicting_participant.organization_id = NEW.organization_id
          AND conflicting_participant.client_id = participant.client_id
          AND conflicting_participant.appointment_id <> NEW.id
          AND conflicting_participant.status IN ('booked', 'confirmed', 'attended')
          AND conflicting.status = 'scheduled'
          AND tstzrange(conflicting.starts_at, conflicting.ends_at, '[)')
              && tstzrange(NEW.starts_at, NEW.ends_at, '[)')
      )
  ) THEN
    RAISE EXCEPTION 'client appointment conflict' USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END;
$$;
