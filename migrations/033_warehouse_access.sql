ALTER TABLE public.dashboard_admins
  ADD COLUMN role text NOT NULL DEFAULT 'admin' CHECK(role IN ('admin','warehouse_admin','warehouse_keeper')),
  ADD COLUMN site_ids uuid[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT warehouse_scope CHECK((role='admin') = (cardinality(site_ids)=0));

CREATE TABLE public.cash_intakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  serial bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  site_id uuid NOT NULL REFERENCES public.cash_sites,
  sale_id uuid REFERENCES public.cash_sales,
  amount integer NOT NULL CHECK(amount>0),
  reference text NOT NULL CHECK(length(reference) BETWEEN 1 AND 250),
  document bytea CHECK(octet_length(document) BETWEEN 1 AND 3145728),
  keeper_id bigint,
  keeper text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','legacy')),
  reviewer_id bigint, reviewer text, reviewed_at timestamptz, reason text,
  CHECK(status='legacy' OR (document IS NOT NULL AND keeper_id IS NOT NULL)),
  CHECK(status IN ('pending','legacy') OR
        (reviewer_id IS NOT NULL AND reviewer_id<>keeper_id AND reviewer IS NOT NULL
         AND reviewer<>keeper AND reviewed_at IS NOT NULL)),
  CHECK(status<>'rejected' OR length(trim(coalesce(reason,'')))>0)
);
INSERT INTO public.cash_intakes(site_id,sale_id,amount,reference,keeper,created_at,status)
SELECT r.site_id,s.id,r.amount,r.reference,r.received_by,r.received_at,'legacy'
FROM public.cash_receipts r LEFT JOIN public.cash_sales s ON s.receipt=r.reference
ORDER BY r.received_at,r.reference;
CREATE UNIQUE INDEX cash_intake_reference ON public.cash_intakes(reference) WHERE status<>'rejected';
CREATE UNIQUE INDEX cash_intake_sale ON public.cash_intakes(sale_id) WHERE status<>'rejected';
CREATE INDEX ON public.cash_intakes(site_id,serial DESC);

CREATE FUNCTION public.cash_final_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND TG_TABLE_NAME='cash_intakes' THEN
   IF OLD.status='pending' AND NEW.status IN ('approved','rejected') AND
     ROW(OLD.id,OLD.serial,OLD.site_id,OLD.sale_id,OLD.amount,OLD.reference,OLD.document,OLD.keeper_id,OLD.keeper,OLD.created_at)
     IS NOT DISTINCT FROM
     ROW(NEW.id,NEW.serial,NEW.site_id,NEW.sale_id,NEW.amount,NEW.reference,NEW.document,NEW.keeper_id,NEW.keeper,NEW.created_at)
   THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'Warehouse records are immutable';
END $$;
CREATE TRIGGER immutable_cash_intake BEFORE UPDATE OR DELETE ON public.cash_intakes
 FOR EACH ROW EXECUTE FUNCTION public.cash_final_record();
CREATE TRIGGER immutable_cash_receipt BEFORE UPDATE OR DELETE ON public.cash_receipts
 FOR EACH ROW EXECUTE FUNCTION public.cash_final_record();
