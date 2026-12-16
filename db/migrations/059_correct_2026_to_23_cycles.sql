-- User-approved correction (2026-12-16): 2026 ends with 23 cycles.
--   C22: Nov 24 - Dec 14 (13 working days; was Nov 24 - Dec 8, 9 days)
--   C23: Dec 15 - Dec 31 (12 working days; was Dec 9 - Dec 18, 8 days)
--   C24 (Dec 21 - 31) is removed and its work folds into C23: its 12 schedule rows and 266 tasks move to C23.
-- C22 has ended and C23 has started, so the Cycles tab cannot make this change; it is recorded as a cycle plan
-- version like the C19 correction (migration 037). The cycles_sync_production_schedule_dates trigger updates the
-- dates on linked schedule rows. Asana's Cycle field is authoritative for tasks, so the version carries an Asana
-- push of C24.26 -> C23.26 for the 266 tasks: run it from Admin > Cycles ("Retry Asana update") right after deploy.
-- Guarded on the current dates, so it applies once and a re-run does nothing.
select pg_advisory_xact_lock(1212241740, 1212301892);

do $$
declare
  c22 constant text := 'rec2C9ZVlynVziUb7';
  c23 constant text := 'recR8u34F46tKoAuS';
  c24 constant text := 'recxEb3HPcWRgFtGL';
begin
  if not exists (select 1 from hb.cycles where cycle_record_id = c22 and end_date = '2026-12-08')
     or not exists (select 1 from hb.cycles where cycle_record_id = c23 and start_date = '2026-12-09')
     or not exists (select 1 from hb.cycles where cycle_record_id = c24) then
    return;
  end if;

  insert into hb.cycle_plan_versions (
    cycle_plan_version_id, plan_year, plan_hash, inputs_json, cycles_json, previous_cycles_json,
    changed_cycle_numbers, note, published_by, production_json, asana_push_json
  )
  select
    'cycle-plan:correction-2026-23-cycles',
    2026,
    'manual-correction',
    jsonb_build_object('source', 'manual correction', 'cycleCount', 23,
                       'c22', jsonb_build_object('endDate', '2026-12-14', 'days', 13),
                       'c23', jsonb_build_object('startDate', '2026-12-15', 'endDate', '2026-12-31', 'days', 12),
                       'removed', 24, 'foldInto', 23),
    (select jsonb_agg(case c.cycle_record_id
                        when c22 then to_jsonb(c) || jsonb_build_object('end_date', '2026-12-14', 'days_in_cycle', 13)
                        else to_jsonb(c) || jsonb_build_object('start_date', '2026-12-15', 'end_date', '2026-12-31', 'days_in_cycle', 12)
                      end order by c.cycle_number)
       from hb.cycles c where c.cycle_record_id in (c22, c23)),
    (select jsonb_agg(to_jsonb(c) order by c.cycle_number) from hb.cycles c where c.cycle_record_id in (c22, c23, c24)),
    '{22,23,24}'::integer[],
    '2026 reduced to 23 cycles: C22 extended to Nov 24 - Dec 14 (13 days), C23 moved to Dec 15 - 31 (12 days), C24 removed and its work folded into C23.',
    'migration 059',
    jsonb_build_object(
      'rows', (select coalesce(jsonb_agg(jsonb_build_object('cycle', 23, 'phase', phase_name, 'vin', vin, 'action', 'move',
                                                            'productionRecordId', production_record_id, 'fromCycleRecordId', c24)), '[]'::jsonb)
                 from hb.production_schedule where cycle_record_id = c24),
      'deletes', '[]'::jsonb
    ),
    (select coalesce(jsonb_agg(jsonb_build_object('rev1TaskInstanceId', rev1_task_instance_id, 'asanaTaskGid', asana_task_gid,
                                                  'label', 'C23.26', 'status', case when asana_task_gid is null then 'no_asana_task' else 'pending' end)
                               order by rev1_task_instance_id), '[]'::jsonb)
       from hb.rev1_task_instances where cycle_record_id = c24)
  on conflict (cycle_plan_version_id) do nothing;

  update hb.cycles
     set end_date = '2026-12-14', days_in_cycle = 13, source_system = 'hawley_cycle_correction', normalized_at = now()
   where cycle_record_id = c22;
  update hb.cycles
     set start_date = '2026-12-15', end_date = '2026-12-31', days_in_cycle = 12, source_system = 'hawley_cycle_correction', normalized_at = now()
   where cycle_record_id = c23;

  update hb.production_schedule
     set cycle_record_id = c23, cycle_number = 23, cycle_label = 'C23', short_cycle_label = 'C23',
         start_date = '2026-12-15', end_date = '2026-12-31', days_in_cycle = 12, normalized_at = now()
   where cycle_record_id = c24;
  update hb.rev1_task_instances
     set cycle_record_id = c23, cycle_label = 'C23', days_in_cycle = 12
   where cycle_record_id = c24;

  delete from hb.cycles where cycle_record_id = c24;
end $$;
