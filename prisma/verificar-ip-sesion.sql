-- Cambia USUARIO_DE_PRUEBA por el nombre de una cuenta que haya iniciado sesión desde la sede.
SELECT
  u.username,
  s.ip,
  s.created_at
FROM "UserSession" AS s
JOIN "User" AS u ON u.id = s.user_id
WHERE u.username = 'USUARIO_DE_PRUEBA'
ORDER BY s.created_at DESC
LIMIT 10;
