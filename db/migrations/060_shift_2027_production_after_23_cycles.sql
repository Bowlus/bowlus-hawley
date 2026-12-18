-- User-approved correction (2026-12-18), follow-up to migration 059.
-- 059 folded C24 into C23, which put two production line-ups in C23: its own (A2 337/338, B336 ... H330)
-- and C24's (A1 339/340, B337 ... H331), so every line had two VINs. 2027 C1 still continued from the old C24.
-- Fix: dropping a cycle shifts production by one cycle.
--   * C23 keeps only its own line-up.
--   * The former C24 line-up (12 rows) becomes 2027 C1.
--   * Each 2027 Cn line-up moves to C(n+1). 2027 C25's line-up is deleted (kept in this version's
--     production_json); publishing 2028 regenerates it as 2028 C1.
--   * Tasks already in a 2027 cycle move one cycle later with their line-up (215 in C1.27 -> C2.27), and the
--     264 former-C24 tasks move to 2027 C1 (C23.26 -> C1.27). Their Asana Cycle field is pushed from
--     Admin > Cycles ("Retry Asana update") after deploy; the retry adds the missing C2.27 option first. The 2 tasks deleted in Asana are marked not_in_asana
--     on the 059 version so its retry button goes away.
-- Guarded on 059's rows still being in C23, so it applies once and a re-run does nothing.
select pg_advisory_xact_lock(1212241740, 1212301892);

do $$
declare
  c23 constant text := 'recR8u34F46tKoAuS';
  v059 constant text := 'cycle-plan:correction-2026-23-cycles';
  moved text[];
  tasks bigint[];
  shifted bigint[];
  c1 record;
begin
  select array_agg(r ->> 'productionRecordId') into moved
    from hb.cycle_plan_versions v, jsonb_array_elements(v.production_json -> 'rows') r
   where v.cycle_plan_version_id = v059;
  if moved is null
     or not exists (select 1 from hb.production_schedule where production_record_id = any(moved) and cycle_record_id = c23)
     or not exists (select 1 from hb.cycles where cycle_record_id = 'hawley-cycle:2027-25') then
    return;
  end if;

  select array_agg((e ->> 'rev1TaskInstanceId')::bigint) into tasks
    from hb.cycle_plan_versions v, jsonb_array_elements(v.asana_push_json) e
   where v.cycle_plan_version_id = v059 and e ->> 'status' = 'pushed';
  select * into c1 from hb.cycles where cycle_record_id = 'hawley-cycle:2027-01';
  select coalesce(array_agg(rev1_task_instance_id), '{}') into shifted
    from hb.rev1_task_instances
   where cycle_record_id like 'hawley-cycle:2027-%' and cycle_record_id <> 'hawley-cycle:2027-25';

  insert into hb.cycle_plan_versions (
    cycle_plan_version_id, plan_year, plan_hash, inputs_json, cycles_json, previous_cycles_json,
    changed_cycle_numbers, note, published_by, production_json, asana_push_json
  )
  select
    'cycle-plan:correction-2027-production-shift',
    2027,
    'manual-correction',
    jsonb_build_object('source', 'manual correction', 'after', v059, 'shift', 1),
    (select jsonb_agg(to_jsonb(c) order by c.cycle_number) from hb.cycles c where c.cycle_record_id like 'hawley-cycle:2027-%'),
    (select jsonb_agg(to_jsonb(c) order by c.cycle_number) from hb.cycles c where c.cycle_record_id like 'hawley-cycle:2027-%'),
    '{}'::integer[],
    'Production shifted one cycle after 2026 dropped to 23 cycles: C23 keeps its own line-up, the former C24 line-up becomes 2027 C1, each 2027 line-up moves one cycle later, and 2027 C25''s line-up waits for the 2028 plan.',
    'migration 060',
    jsonb_build_object(
      'rows',
        (select coalesce(jsonb_agg(jsonb_build_object('cycle', 1, 'year', 2027, 'phase', phase_name, 'vin', vin, 'action', 'move',
                                                      'productionRecordId', production_record_id, 'fromCycleRecordId', c23)), '[]'::jsonb)
           from hb.production_schedule where production_record_id = any(moved))
        ||
        (select coalesce(jsonb_agg(jsonb_build_object('cycle', ps.cycle_number + 1, 'year', 2027, 'phase', ps.phase_name, 'vin', ps.vin,
                                                      'action', 'move', 'productionRecordId', ps.production_record_id,
                                                      'fromCycleRecordId', ps.cycle_record_id)), '[]'::jsonb)
           from hb.production_schedule ps
          where ps.cycle_record_id like 'hawley-cycle:2027-%' and ps.cycle_record_id <> 'hawley-cycle:2027-25'),
      'deletes',
        (select coalesce(jsonb_agg(to_jsonb(ps)), '[]'::jsonb)
           from hb.production_schedule ps where ps.cycle_record_id = 'hawley-cycle:2027-25')
    ),
    (select coalesce(jsonb_agg(jsonb_build_object('rev1TaskInstanceId', t.rev1_task_instance_id, 'asanaTaskGid', t.asana_task_gid,
                                                  'label', case when t.rev1_task_instance_id = any(tasks) then 'C1.27'
                                                                else 'C' || (oc.cycle_number + 1) || '.27' end,
                                                  'status', 'pending') order by t.rev1_task_instance_id), '[]'::jsonb)
       from hb.rev1_task_instances t left join hb.cycles oc on oc.cycle_record_id = t.cycle_record_id
      where (t.rev1_task_instance_id = any(tasks) or t.rev1_task_instance_id = any(shifted)) and t.asana_task_gid is not null)
  on conflict (cycle_plan_version_id) do nothing;

  -- 2027 C25's line-up is recorded above and regenerated by the 2028 plan.
  delete from hb.production_schedule where cycle_record_id = 'hawley-cycle:2027-25';

  -- 2027 C1..C24 -> C2..C25.
  update hb.production_schedule ps
     set cycle_record_id = nc.cycle_record_id, cycle_number = nc.cycle_number, cycle_label = nc.cycle_label,
         short_cycle_label = nc.cycle_label,
         schedule_key = regexp_replace(ps.schedule_key, '^C[0-9]+(\.[0-9]+)?::', 'C' || nc.cycle_number || '.27::'),
         schedule_name = regexp_replace(ps.schedule_name, '^[0-9]+-', nc.cycle_number || '-'),
         start_date = nc.start_date, end_date = nc.end_date, days_in_cycle = nc.days_in_cycle,
         source_system = 'hawley_cycle_correction', normalized_at = now()
    from hb.cycles oc, hb.cycles nc
   where oc.cycle_record_id = ps.cycle_record_id
     and oc.cycle_record_id like 'hawley-cycle:2027-%'
     and nc.cycle_record_id like 'hawley-cycle:2027-%'
     and nc.cycle_number = oc.cycle_number + 1;

  -- Former C24 line-up -> 2027 C1.
  update hb.production_schedule ps
     set cycle_record_id = c1.cycle_record_id, cycle_number = c1.cycle_number, cycle_label = c1.cycle_label,
         short_cycle_label = c1.cycle_label,
         schedule_key = regexp_replace(ps.schedule_key, '^C[0-9]+(\.[0-9]+)?::', 'C1.27::'),
         schedule_name = regexp_replace(ps.schedule_name, '^[0-9]+-', '1-'),
         start_date = c1.start_date, end_date = c1.end_date, days_in_cycle = c1.days_in_cycle,
         source_system = 'hawley_cycle_correction', normalized_at = now()
   where ps.production_record_id = any(moved);

  -- Tasks already in 2027 C1..C24 -> C2..C25 (before the former C24 tasks land in C1).
  update hb.rev1_task_instances t
     set cycle_record_id = nc.cycle_record_id, cycle_label = nc.cycle_label, days_in_cycle = nc.days_in_cycle,
         phase_cycle_bucket_key = case when t.phase_record_id is null then null else t.phase_record_id || '::' || nc.cycle_record_id end,
         phase_cycle_key = case when t.phase_record_id is null then null else t.phase_record_id || '::' || nc.cycle_record_id end,
         phase_cycle_load_record_id = null, worker_phase_allocation_record_id = null, normalized_at = now()
    from hb.cycles oc, hb.cycles nc
   where t.rev1_task_instance_id = any(shifted)
     and oc.cycle_record_id = t.cycle_record_id
     and nc.cycle_record_id like 'hawley-cycle:2027-%'
     and nc.cycle_number = oc.cycle_number + 1;

  -- Former C24 tasks -> 2027 C1. Load/allocation links are recomputed by the next HB rebuild.
  update hb.rev1_task_instances
     set cycle_record_id = c1.cycle_record_id, cycle_label = c1.cycle_label, days_in_cycle = c1.days_in_cycle,
         phase_cycle_bucket_key = case when phase_record_id is null then null else phase_record_id || '::' || c1.cycle_record_id end,
         phase_cycle_key = case when phase_record_id is null then null else phase_record_id || '::' || c1.cycle_record_id end,
         phase_cycle_load_record_id = null, worker_phase_allocation_record_id = null, normalized_at = now()
   where rev1_task_instance_id = any(tasks);

  -- The 2 tasks Asana no longer has: stop offering a retry on 059.
  update hb.cycle_plan_versions v
     set asana_push_json = (select jsonb_agg(case when e ->> 'status' = 'failed' and e ->> 'error' ilike '%404%'
                                                  then e || jsonb_build_object('status', 'not_in_asana') else e end)
                              from jsonb_array_elements(v.asana_push_json) e)
   where v.cycle_plan_version_id = v059;
end $$;
