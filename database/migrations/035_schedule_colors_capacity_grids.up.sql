-- Cores em modalidades/serviços, expediente por serviço/modalidade/tipo e finalidade da grade.

ALTER TABLE modalities
  ADD COLUMN color text,
  ADD CONSTRAINT modalities_color_hex
    CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$');

ALTER TABLE services
  ADD COLUMN color text,
  ADD CONSTRAINT services_color_hex
    CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$');

ALTER TABLE availability_rules
  ADD COLUMN modality_id uuid,
  ADD COLUMN service_id uuid,
  ADD COLUMN attendance_mode text,
  ADD CONSTRAINT availability_rules_modality_fk
    FOREIGN KEY (organization_id, modality_id) REFERENCES modalities (organization_id, id),
  ADD CONSTRAINT availability_rules_service_fk
    FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id),
  ADD CONSTRAINT availability_rules_attendance_mode
    CHECK (
      (kind = 'working_hours' AND (attendance_mode IS NULL OR attendance_mode IN ('individual', 'collective', 'any')))
      OR (kind <> 'working_hours' AND attendance_mode IS NULL)
    ),
  ADD CONSTRAINT availability_rules_service_scope
    CHECK (kind = 'working_hours' OR (modality_id IS NULL AND service_id IS NULL)),
  ADD CONSTRAINT availability_rules_individual_limit
    CHECK (attendance_mode IS DISTINCT FROM 'individual' OR client_limit = 1);

ALTER TABLE schedule_grids
  ADD COLUMN purpose text NOT NULL DEFAULT 'regular',
  ADD CONSTRAINT schedule_grids_purpose
    CHECK (purpose IN ('regular', 'replacement', 'both'));

CREATE OR REPLACE FUNCTION enforce_fixed_recurring_participant() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status NOT IN ('booked', 'confirmed', 'attended') THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM appointments appointment
    WHERE appointment.organization_id = NEW.organization_id
      AND appointment.id = NEW.appointment_id
      AND appointment.recurrence_rule_id IS NOT NULL
      AND appointment.appointment_type = 'individual'
  ) AND NOT EXISTS (
    SELECT 1 FROM clients client
    WHERE client.organization_id = NEW.organization_id
      AND client.id = NEW.client_id
      AND client.client_type = 'fixed'
      AND client.status = 'active' AND client.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'recurring appointments require fixed client' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION validate_scheduled_appointment() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  availability_conflict text;
  effective_modality_id uuid;
  has_restricted_rule boolean;
  matches_any_rule boolean;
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

  IF NEW.modality_id IS NOT NULL THEN
    effective_modality_id := NEW.modality_id;
  ELSIF NEW.service_id IS NOT NULL THEN
    SELECT modality_id INTO effective_modality_id
    FROM services
    WHERE organization_id = NEW.organization_id AND id = NEW.service_id;
  END IF;

  SELECT
    COALESCE(bool_or(
      available.service_id IS NOT NULL
      OR available.modality_id IS NOT NULL
      OR available.attendance_mode IN ('individual', 'collective')
    ), false),
    COALESCE(bool_or(
      (available.service_id IS NULL OR available.service_id = NEW.service_id)
      AND (available.modality_id IS NULL OR available.modality_id = effective_modality_id)
      AND (
        available.attendance_mode IS NULL
        OR available.attendance_mode = 'any'
        OR (available.attendance_mode = 'individual' AND NEW.appointment_type = 'individual')
        OR (available.attendance_mode = 'collective' AND NEW.appointment_type = 'class')
      )
    ), false)
  INTO has_restricted_rule, matches_any_rule
  FROM availability_rules available
  WHERE available.organization_id = NEW.organization_id
    AND available.professional_id = NEW.professional_id
    AND available.unit_id = NEW.unit_id
    AND available.active
    AND available.kind = 'working_hours'
    AND (
      (
        available.weekday IS NOT NULL
        AND extract(isodow FROM NEW.starts_at AT TIME ZONE available.timezone) = available.weekday
        AND (NEW.starts_at AT TIME ZONE available.timezone)::date
            = (NEW.ends_at AT TIME ZONE available.timezone)::date
        AND (NEW.starts_at AT TIME ZONE available.timezone)::time >= available.local_start_time
        AND (NEW.ends_at AT TIME ZONE available.timezone)::time <= available.local_end_time
      )
      OR (
        available.starts_at IS NOT NULL
        AND NEW.starts_at >= available.starts_at
        AND NEW.ends_at <= available.ends_at
      )
    );

  IF has_restricted_rule AND NOT matches_any_rule THEN
    RAISE EXCEPTION 'appointment service not allowed in availability' USING ERRCODE = '23514';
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
