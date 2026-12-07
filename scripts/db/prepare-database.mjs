import pg from 'pg'
import { getDatabaseUrl } from './config.mjs'

const { Client } = pg

async function connectWithRetry(connectionString, maxAttempts = 10, delayMs = 1500) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const client = new Client({ connectionString })
    try {
      await client.connect()
      return client
    } catch (error) {
      await client.end().catch(() => undefined)
      if (attempt === maxAttempts) throw error
      console.warn(`aguardando PostgreSQL (${attempt}/${maxAttempts}): ${error.message}`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

async function prepareDatabase() {
  const client = await connectWithRetry(getDatabaseUrl())
  try {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clinicflow_app') THEN
          CREATE ROLE clinicflow_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
      END;
      $$;
    `).catch((error) => {
      console.warn(`papel clinicflow_app não criado: ${error.message}`)
    })

    const role = await client.query(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    )
    const current = role.rows[0]
    if (current?.rolsuper || current?.rolbypassrls) {
      console.log('conexão administrativa ignora RLS')
      return
    }

    try {
      await client.query('ALTER ROLE CURRENT_USER BYPASSRLS')
      console.log('BYPASSRLS aplicado à conexão administrativa')
    } catch (error) {
      console.warn(`BYPASSRLS indisponível neste banco: ${error.message}`)
    }
  } finally {
    await client.end()
  }
}

prepareDatabase().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
