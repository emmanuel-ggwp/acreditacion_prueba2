UPDATE participants p
SET guest_companion = true,
    guest_count = 1,
    guest_loads = 0,
    updated_at = CURRENT_TIMESTAMP
WHERE p.event_id = 'd2da5e1c-affb-4418-8569-e32b16e56deb'::uuid
  AND p.deleted_at IS NULL
  AND p.custom_data::jsonb #> '{q_tt2xyrl,enabled}' = 'true'::jsonb
  AND COALESCE(p.guest_loads,0) = 0 AND COALESCE(p.guest_count,0) IN (0,1)
  AND NOT (COALESCE(p.guest_companion,false) AND COALESCE(p.guest_count,0) = 1 AND COALESCE(p.guest_loads,0) = 0)
RETURNING p.id, p.first_name, p.last_name, p.document_number, p.guest_companion, p.guest_count, p.guest_loads
