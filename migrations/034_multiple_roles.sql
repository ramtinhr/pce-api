ALTER TABLE public.dashboard_admins
  ADD COLUMN roles text[] NOT NULL DEFAULT ARRAY['admin'],
  ADD COLUMN keeper_site_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN manager_site_ids uuid[] NOT NULL DEFAULT '{}';

UPDATE public.dashboard_admins SET roles=ARRAY[role],
  keeper_site_ids=CASE WHEN role='warehouse_keeper' THEN site_ids ELSE '{}' END,
  manager_site_ids=CASE WHEN role='warehouse_admin' THEN site_ids ELSE '{}' END;

ALTER TABLE public.dashboard_admins
  DROP CONSTRAINT warehouse_scope, DROP COLUMN role, DROP COLUMN site_ids,
  ADD CONSTRAINT dashboard_role_scope CHECK (
    roles <@ ARRAY['admin','warehouse_admin','warehouse_keeper']
    AND cardinality(roles)>0
    AND cardinality(roles)=('admin'=ANY(roles))::int+('warehouse_admin'=ANY(roles))::int+('warehouse_keeper'=ANY(roles))::int
    AND ('warehouse_keeper'=ANY(roles))=(cardinality(keeper_site_ids)>0)
    AND ('warehouse_admin'=ANY(roles))=(cardinality(manager_site_ids)>0)
  );
