const { ConfigModule } = require('@nestjs/config');
const { PrismaClient } = require('@prisma/client');
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');

// Load the backend .env before PrismaClient reads DATABASE_URL.
ConfigModule.forRoot({ isGlobal: true });

const prisma = new PrismaClient();

const usage = () => console.log([
  'Uso:',
  '',
  '  npm run db:network-access -- check <usuario>',
  '  npm run db:network-access -- migrate',
  '',
  'check   Muestra las últimas sesiones y las IP que registró el backend.',
  'migrate Agrega NetworkAccess y User.network_access; las cuentas existentes quedan PUBLIC.',
].join('\n'));

async function checkSessions(username) {
  const sessions = await prisma.$queryRaw`
    SELECT u.username, s.ip, s.created_at
    FROM "UserSession" AS s
    JOIN "User" AS u ON u.id = s.user_id
    WHERE u.username = ${username}
    ORDER BY s.created_at DESC
    LIMIT 10
  `;

  if (!sessions.length) {
    console.log(`No se encontraron sesiones para "${username}".`);
    return;
  }

  console.table(sessions.map((session) => ({
    usuario: session.username,
    ip: session.ip ?? '(sin IP registrada)',
    fecha: session.created_at.toISOString(),
  })));
}

async function migrate() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Falta DATABASE_URL. Verifica el .env del backend.');
  const target = new URL(databaseUrl);
  const databaseName = decodeURIComponent(target.pathname.replace(/^\//, '')) || '(sin nombre)';
  console.log(`Base de datos destino: ${target.hostname}/${databaseName}`);
  console.log('Se agregará NetworkAccess y el campo network_access con PUBLIC por defecto.');

  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question('Para continuar escribe APLICAR: ');
    if (answer.trim() !== 'APLICAR') {
      console.log('Cancelado. No se modificó la base de datos.');
      return;
    }
  } finally {
    rl.close();
  }

  const [enumExists] = await prisma.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typname = 'NetworkAccess' AND n.nspname = current_schema()
    ) AS exists
  `;

  if (!enumExists.exists) {
    await prisma.$executeRawUnsafe('CREATE TYPE "NetworkAccess" AS ENUM (\'PUBLIC\', \'INTERNAL\')');
  } else {
    for (const value of ['PUBLIC', 'INTERNAL']) {
      const [labelExists] = await prisma.$queryRaw`
        SELECT EXISTS (
          SELECT 1 FROM pg_enum e
          JOIN pg_type t ON t.oid = e.enumtypid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE t.typname = 'NetworkAccess'
            AND n.nspname = current_schema()
            AND e.enumlabel = ${value}
        ) AS exists
      `;
      if (!labelExists.exists) {
        await prisma.$executeRawUnsafe(`ALTER TYPE "NetworkAccess" ADD VALUE '${value}'`);
      }
    }
  }

  const [columnExists] = await prisma.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'User'
        AND column_name = 'network_access'
    ) AS exists
  `;
  if (!columnExists.exists) {
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "User" ADD COLUMN "network_access" "NetworkAccess" NOT NULL DEFAULT \'PUBLIC\'',
    );
  }

  console.log('Actualización completada. Las cuentas existentes conservan acceso PUBLIC.');
}

async function main() {
  const [action, username] = process.argv.slice(2);
  if (action === 'check' && username) return checkSessions(username);
  if (action === 'migrate') return migrate();
  usage();
  if (action && action !== 'help' && action !== '--help' && action !== '-h') process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
