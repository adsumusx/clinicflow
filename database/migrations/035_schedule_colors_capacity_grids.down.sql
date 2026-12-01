-- Reverte cores, expediente por serviço/modalidade/tipo e finalidade da grade.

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

ALTER TABLE schedule_grids
  DROP CONSTRAINT schedule_grids_purpose,
  DROP COLUMN purpose;

ALTER TABLE availability_rules
  DROP CONSTRAINT availability_rules_individual_limit,
  DROP CONSTRAINT availability_rules_service_scope,
  DROP CONSTRAINT availability_rules_attendance_mode,
  DROP CONSTRAINT availability_rules_service_fk,
  DROP CONSTRAINT availability_rules_modality_fk,
  DROP COLUMN attendance_mode,
  DROP COLUMN service_id,
  DROP COLUMN modality_id;

ALTER TABLE services
  DROP CONSTRAINT services_color_hex,
  DROP COLUMN color;

ALTER TABLE modalities
  DROP CONSTRAINT modalities_color_hex,
  DROP COLUMN color;
