-- Photo verification is evidence for job completion: once a supervisor or admin verified a photo
-- (verified, verified_by, verified_at), that record is final. The app only ever sets these
-- columns from unverified to verified (src/server/jobs/evidence.ts, under the job row lock); this
-- trigger makes the database refuse anything else, so a verification can't be withdrawn,
-- re-attributed or back-dated by any code path. Its row may still be deleted with its job.

CREATE FUNCTION job_photos_verification_is_final() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.verified AND (
    NEW.verified IS DISTINCT FROM OLD.verified OR
    NEW.verified_by IS DISTINCT FROM OLD.verified_by OR
    NEW.verified_at IS DISTINCT FROM OLD.verified_at
  ) THEN
    RAISE EXCEPTION 'photo % is already verified; its verification cannot change', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  -- The photo stays where it is: verification never moves it to another job or tenant.
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.job_id IS DISTINCT FROM OLD.job_id THEN
    RAISE EXCEPTION 'photo % cannot move to another job', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER job_photos_verification_is_final
  BEFORE UPDATE ON job_photos
  FOR EACH ROW EXECUTE FUNCTION job_photos_verification_is_final();
