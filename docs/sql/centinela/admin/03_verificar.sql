SELECT
  count(*) AS respondieron_si,
  count(*) FILTER (WHERE NOT (NOT (COALESCE(p.guest_companion,false) AND COALESCE(p.guest_count,0) = 1 AND COALESCE(p.guest_loads,0) = 0))) AS si_sincronizados,
  count(*) FILTER (WHERE NOT (COALESCE(p.guest_companion,false) AND COALESCE(p.guest_count,0) = 1 AND COALESCE(p.guest_loads,0) = 0) AND COALESCE(p.guest_loads,0) = 0 AND COALESCE(p.guest_count,0) IN (0,1)) AS pendientes_seguros,
  count(*) FILTER (WHERE NOT (COALESCE(p.guest_companion,false) AND COALESCE(p.guest_count,0) = 1 AND COALESCE(p.guest_loads,0) = 0) AND NOT (COALESCE(p.guest_loads,0) = 0 AND COALESCE(p.guest_count,0) IN (0,1))) AS revisar_sin_modificar
FROM participants p
WHERE p.event_id = 'd2da5e1c-affb-4418-8569-e32b16e56deb'::uuid
  AND p.deleted_at IS NULL
  AND p.custom_data::jsonb #> '{q_tt2xyrl,enabled}' = 'true'::jsonb
