// ============================================================
// Bootstrap του πρώτου λογαριασμού διαχειριστή.
//
// Χρήση (από το backend/):
//   npm run admin:create -- --email cosniko@msn.com --password "******" --name "Cosniko"
//
// Idempotent: αν ο χρήστης υπάρχει, απλώς εξασφαλίζει role = admin.
// Με --reset-password αλλάζει και τον κωδικό του.
// ============================================================

// ΠΡΕΠΕΙ να είναι το πρώτο import: φορτώνει το .env.local πριν διαβαστεί το DATABASE_URL.
import '../src/env';

import { Pool } from 'pg';
import { hashPassword } from 'better-auth/crypto';
import { createAuth, ensureAuthSchema } from '../src/services/auth.service';

interface Args {
  email?: string;
  password?: string;
  name?: string;
  resetPassword: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { resetPassword: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--email':
        args.email = argv[++i];
        break;
      case '--password':
        args.password = argv[++i];
        break;
      case '--name':
        args.name = argv[++i];
        break;
      case '--reset-password':
        args.resetPassword = true;
        break;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const email = (args.email || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = args.password || process.env.ADMIN_PASSWORD || '';
  const name = (args.name || process.env.ADMIN_NAME || '').trim() || email.split('@')[0];

  if (!email || !password) {
    console.error('Χρήση: npm run admin:create -- --email <email> --password <password> [--name <name>]');
    process.exit(1);
  }

  if (password.length < 8) {
    console.error('Ο κωδικός διαχειριστή πρέπει να έχει τουλάχιστον 8 χαρακτήρες.');
    process.exit(1);
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('Το DATABASE_URL δεν έχει οριστεί (ελέγξτε το medilab/.env.local).');
    process.exit(1);
  }

  const pool = new Pool({ connectionString, ssl: { rejectUnauthorized: false } });
  pool.on('error', err => console.warn('Postgres pool error:', err.message));

  try {
    const schemaReady = await ensureAuthSchema(pool);
    if (!schemaReady) {
      throw new Error('Το schema neon_auth δεν υπάρχει. Εκτελέστε πρώτα τη migration του API.');
    }

    const auth = createAuth(pool);

    const existing = await pool.query(
      'SELECT id, email, name, role FROM neon_auth."user" WHERE lower(email) = lower($1)',
      [email]
    );

    let userId: string;

    if (existing.rows.length === 0) {
      const result = await auth.api.signUpEmail({
        body: { email, password, name },
      });
      userId = result.user.id;

      // Το autoSignIn δημιουργεί session — δεν χρειάζεται για bootstrap λογαριασμό.
      await pool.query('DELETE FROM neon_auth."session" WHERE "userId" = $1', [userId]);
      console.log(`✅ Δημιουργήθηκε λογαριασμός: ${email}`);
    } else {
      userId = existing.rows[0].id;
      console.log(`ℹ️  Ο λογαριασμός υπάρχει ήδη: ${email}`);
    }

    await pool.query(
      `UPDATE neon_auth."user"
         SET role = 'admin', name = COALESCE(NULLIF($2, ''), name), "updatedAt" = NOW()
       WHERE id = $1`,
      [userId, name]
    );

    if (existing.rows.length > 0 && args.resetPassword) {
      const passwordHash = await hashPassword(password);
      const updated = await pool.query(
        `UPDATE neon_auth.account
            SET password = $2, "updatedAt" = NOW()
          WHERE "userId" = $1 AND "providerId" = 'credential'`,
        [userId, passwordHash]
      );
      if (updated.rowCount === 0) {
        throw new Error('Δεν βρέθηκε credential account για αλλαγή κωδικού.');
      }
      console.log('🔑 Ο κωδικός ενημερώθηκε.');
    }

    await pool.query('DELETE FROM neon_auth."session" WHERE "userId" = $1', [userId]);

    const check = await pool.query(
      'SELECT id, email, name, role FROM neon_auth."user" WHERE id = $1',
      [userId]
    );
    console.log('👤 Διαχειριστής:', check.rows[0]);
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('❌ Σφάλμα δημιουργίας διαχειριστή:', err?.message || err);
  process.exit(1);
});
