-- Two-letter part numbers (24604BE, 24605AL) were seeded as one whole base with an empty revision, so the desk numbered
-- the next one 24604BEA. The last letter is the one that moves with each change (24604BE -> 24604BF), so store them as
-- base 24604B, revision E. The first letter stays in the base: 24604AG and 24604BE are both released, and releasing
-- 24604BF must supersede only 24604BE. Part numbers don't change (base || revision is the same text), and each revision
-- row keeps its revision_id, status, sheets and Part Revision links. As in 058, a group is left whole when its
-- revisions have different names or the base it would join already exists. The history trigger records every move.
do $$
begin
  perform set_config('hawley.actor', 'migration 061 split two-letter part numbers', true);

  create temporary table two_letter_split on commit drop as
  select r.revision_id, r.part_base as old_base, left(r.part_base, -1) as new_base, right(r.part_base, 1) as new_revision
    from parts.cnc_part_revisions r
   where r.revision = '' and r.part_base ~ '^[0-9]+[A-Z][A-Z]$';

  delete from two_letter_split s
   where s.new_base in (
           select new_base from two_letter_split l join parts.cnc_part_revisions r using (revision_id)
            group by new_base having count(distinct lower(trim(r.part_name))) > 1)
      or exists (select 1 from parts.cnc_parts p where p.part_base = s.new_base);

  insert into parts.cnc_parts (part_base, part_name, notes)
  select distinct on (s.new_base) s.new_base, p.part_name, p.notes
    from two_letter_split s join parts.cnc_parts p on p.part_base = s.old_base
   order by s.new_base, s.new_revision desc;

  update parts.cnc_part_revisions r
     set part_base = s.new_base, revision = s.new_revision
    from two_letter_split s
   where r.revision_id = s.revision_id;

  delete from parts.cnc_parts p
   where p.part_base in (select old_base from two_letter_split)
     and not exists (select 1 from parts.cnc_part_revisions r where r.part_base = p.part_base);
end $$;
