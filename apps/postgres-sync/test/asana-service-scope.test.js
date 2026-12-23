import test from 'node:test';
import assert from 'node:assert/strict';
import { isServicePortfolio, portfolioScopeForProject, recrawlScope } from '../src/asana-scope.js';
import { normalizeHawleyTables } from '../src/build-hb.js';

const named = portfolio_name => ({ portfolio_name });

test('each portfolio maps to its own import scope', () => {
  const scopes = {
    'Service - 2026': 'service2026', 'Service -  2027': 'service2027', 'VINs - 2026': 'vin', 'VINs - 2025': 'vin2025',
    'Fabrication - 2026': 'fabrication', 'Frames - 2026': 'frames', 'CNC - 2026': 'cnc', 'Engineering Changes': 'engineering'
  };
  for (const [name, scope] of Object.entries(scopes)) assert.equal(portfolioScopeForProject(named(name)), scope, name);
  assert.equal(isServicePortfolio('VINs - 2026'), false);
});

test('new service projects recrawl only service work; mixed sources recrawl everything', () => {
  assert.equal(recrawlScope([named('Service - 2026'), named('Service -  2027')]), 'service');
  assert.equal(recrawlScope([named('Engineering Changes')]), 'engineering');
  assert.equal(recrawlScope([named('Service - 2026'), named('VINs - 2026')]), '');
  assert.equal(recrawlScope([]), '');
});

async function importTask(portfolio_name) {
  const tables = {
    'hb.work_force': [{ workforce_record_id: 'worker-1', worker_name: 'Worker', worker_email: 'worker@example.test' }],
    'hb.cycles': [{ cycle_record_id: 'cycle-23', cycle_number: 23, cycle_label: 'C23.26', start_date: '2026-12-15', end_date: '2026-12-31', days_in_cycle: 11 }],
    'hb.phases': [{ phase_record_id: 'phase-b', phase_name: 'Phase B', section_column: 'Phase B' }],
    'hb.models': [], 'hb.rev1_task_instances': []
  };
  const field = (name, display_value) => ({ gid: name, name, display_value });
  const asana = {
    gid: 'task-1', name: 'Remove Interior Components', completed: false, project_gid: 'p1', project_name: '296 - Sample - Dent Repair',
    portfolio_name, assignee_name: 'Worker', assignee_email: 'worker@example.test', raw_json: {}, synced_at: '2026-12-23T20:00:00Z',
    memberships_json: [{ project: { gid: 'p1', name: '296 - Sample - Dent Repair' }, section: { gid: 's1', name: 'Phase B' } }],
    custom_fields_json: [field('Cycle', 'C23.26'), field('VIN', '296'), field('Assigned On', '2026-12-23T00:00:00.000Z')]
  };
  let inserted;
  await normalizeHawleyTables({ async query(sql, params) {
    const table = /^select \* from (hb\.\w+)$/.exec(sql)?.[1];
    if (table) return { rows: structuredClone(tables[table]) };
    if (sql.includes('from raw.asana_tasks')) return { rows: [asana] };
    if (/insert into\s+"?hb"?\."?rev1_task_instances/i.test(sql)) inserted = { sql, params };
    return { rows: [] };
  } });
  const columns = inserted.sql.match(/\(([^)]*)\)/)[1].split(',').map(column => column.trim().replaceAll('"', ''));
  return Object.fromEntries(columns.map((column, index) => [column, inserted.params[index]]));
}

test('an assigned service task reaches its worker without joining production load', async () => {
  const service = await importTask('Service - 2026');
  assert.deepEqual([service.assigned_on, service.worker_email, service.vin, service.cycle_label], ['2026-12-23', 'worker@example.test', 296, 'C23.26']);
  assert.deepEqual([service.phase_record_id, service.phase_cycle_key, service.active_in_production], [null, null, false]);

  const production = await importTask('VINs - 2026');
  assert.deepEqual([production.phase_record_id, production.active_in_production], ['phase-b', true], 'same task in a VIN portfolio still counts');
});
