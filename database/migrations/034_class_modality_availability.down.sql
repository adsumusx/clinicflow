CREATE OR REPLACE FUNCTION appointment_matches_availability(
  candidate_organization_id uuid,
  candidate_professional_id uuid,
  candidate_unit_id uuid,
  candidate_starts_at timestamptz,
  candidate_ends_at timestamptz
) RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT
    EXISTS (
      SELECT 1
      FROM availability_rules available
      WHERE available.organization_id = candidate_organization_id
        AND available.professional_id = candidate_professional_id
        AND available.unit_id = candidate_unit_id
        AND available.active
        AND available.kind = 'working_hours'
        AND (
          (
            available.weekday IS NOT NULL
            AND extract(isodow FROM candidate_starts_at AT TIME ZONE available.timezone) = available.weekday
            AND (candidate_starts_at AT TIME ZONE available.timezone)::date
                = (candidate_ends_at AT TIME ZONE available.timezone)::date
            AND (candidate_starts_at AT TIME ZONE available.timezone)::time >= available.local_start_time
            AND (candidate_ends_at AT TIME ZONE available.timezone)::time <= available.local_end_time
          )
          OR
          (
            available.starts_at IS NOT NULL
            AND candidate_starts_at >= available.starts_at
            AND candidate_ends_at <= available.ends_at
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1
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
          OR
          (
            blocked.starts_at IS NOT NULL
            AND tstzrange(candidate_starts_at, candidate_ends_at, '[)')
                && tstzrange(blocked.starts_at, blocked.ends_at, '[)')
          )
        )
    );
$$;

CREATE OR REPLACE FUNCTION validate_scheduled_appointment() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status <> 'scheduled' THEN RETURN NEW; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM professionals
    WHERE organization_id = NEW.organization_id AND id = NEW.professional_id
      AND active AND deleted_at IS NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM units
    WHERE organization_id = NEW.organization_id AND id = NEW.unit_id AND active
  ) OR NOT EXISTS (
    SELECT 1 FROM services service
    JOIN modalities modality
      ON modality.organization_id = service.organization_id AND modality.id = service.modality_id
    WHERE service.organization_id = NEW.organization_id AND service.id = NEW.service_id
      AND service.active AND modality.active
  ) OR (
    NEW.room_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM rooms
      WHERE organization_id = NEW.organization_id AND id = NEW.room_id
        AND unit_id = NEW.unit_id AND active
    )
  ) THEN
    RAISE EXCEPTION 'inactive or incompatible schedule resource' USING ERRCODE = '23514';
  END IF;

  IF NOT appointment_matches_availability(
    NEW.organization_id, NEW.professional_id, NEW.unit_id, NEW.starts_at, NEW.ends_at
  ) THEN
    RAISE EXCEPTION 'appointment outside professional availability' USING ERRCODE = '23P01';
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

DROP FUNCTION IF EXISTS appointment_availability_conflict(uuid, uuid, uuid, timestamptz, timestamptz);

INSERT INTO services (organization_id, modality_id, name, duration_minutes, active)
SELECT DISTINCT appointment.organization_id, appointment.modality_id,
       left('Turma ' || modality.name || ' ' || left(modality.id::text, 8), 120),
       50, true
FROM appointments appointment
JOIN modalities modality
  ON modality.organization_id = appointment.organization_id
 AND modality.id = appointment.modality_id
WHERE appointment.service_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM services service
    WHERE service.organization_id = appointment.organization_id
      AND service.modality_id = appointment.modality_id
  );

UPDATE appointments appointment
SET service_id = COALESCE(
  (
    SELECT service.id FROM services service
    WHERE service.organization_id = appointment.organization_id
      AND service.modality_id = appointment.modality_id
    ORDER BY service.id LIMIT 1
  ),
  (
    SELECT service.id FROM services service
    WHERE service.organization_id = appointment.organization_id
    ORDER BY service.id LIMIT 1
  )
)
WHERE appointment.service_id IS NULL;

UPDATE schedule_grids grid
SET service_id = COALESCE(
  (
    SELECT service.id FROM services service
    WHERE service.organization_id = grid.organization_id
      AND service.modality_id = grid.modality_id
    ORDER BY service.id LIMIT 1
  ),
  (
    SELECT service.id FROM services service
    WHERE service.organization_id = grid.organization_id
    ORDER BY service.id LIMIT 1
  )
)
WHERE grid.service_id IS NULL;

ALTER TABLE appointments
  DROP CONSTRAINT IF EXISTS appointments_service_or_modality,
  DROP CONSTRAINT IF EXISTS appointments_modality_fk,
  DROP COLUMN IF EXISTS modality_id,
  ALTER COLUMN service_id SET NOT NULL;

ALTER TABLE schedule_grids
  DROP CONSTRAINT IF EXISTS schedule_grids_service_or_modality,
  DROP CONSTRAINT IF EXISTS schedule_grids_modality_fk,
  DROP COLUMN IF EXISTS modality_id,
  ALTER COLUMN service_id SET NOT NULL;
