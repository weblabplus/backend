import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import multer from 'multer';
import { toNodeHandler } from 'better-auth/node';
import { labParserFactory } from '@medilab/lab-parser';
import { ruleEngine } from '@medilab/rule-engine';
import { MLEngine } from '@medilab/ml-engine';
import { reportGenerator } from '@medilab/report-generator';
import { SeverityLevel, Patient, Visit, Referral, Exam, Appointment, AppointmentStatus } from '@medilab/core';
import { referenceRangeManager } from '@medilab/reference-ranges';
import { authMiddleware, requireRole, requestLogger, rateLimiter } from '../middleware';
import { corsOptions, getAllowedOrigins, hasPublicOrigin, isDeployed, isLocalConfigLeaked, isOriginAllowed } from '../config/cors';
import { DATA_DIR } from '../config/data-dir';
import { dbService, financeStatusFromAmounts, type FinanceEntry, type FinancePayment, type FinanceEntryStatus } from '../db/db.service';
import {
  listBillingServices,
  createBillingService,
  updateBillingService,
  deleteBillingService,
  listHealthUnits,
  listUnitBillings,
  getUnitBilling,
  saveUnitBilling,
  listBillingInvoices,
  getBillingInvoiceById,
  generateMonthlyInvoices,
  getUserHealthUnitIds,
  isValidPeriod,
  previousPeriod,
} from '../services/billing.service';
import {
  BOOT_VIVA_API_KEY,
  BOOT_VIVA_CLIENT_ID,
  BOOT_VIVA_CLIENT_SECRET,
  BOOT_VIVA_ENVIRONMENT,
  BOOT_VIVA_MERCHANT_ID,
  BOOT_VIVA_SOURCE_CODE,
} from '../env';
import {
  getAuth,
  getAuthPool,
  getAuthSession,
  deleteAuthUser,
  isAuthConfigured,
} from '../services/auth.service';
import {
  ensureFreshConnection,
  isEfulfillmentConfigured,
  syncUser,
  testApiKey,
  searchReferralsByAmka,
  importReferralsAsVisit,
  searchReferralByBarcode,
  importReferralAsVisit,
  executeAndImportReferral,
  cancelImportedReferral,
  IMPORT_VISIT_REASON,
  REFRESH_INTERVAL_MS,
  CONNECTION_TTL_MS,
} from '../services/efulfillment.service';
import { encryptSecret } from '../services/crypto.service';
import { checkIntegrations } from '../services/integrations.service';
import {
  sendReferralToCenter,
  previewCenterSend,
  fetchResultsFromCenter,
  ReferenceCenterError,
} from '../services/reference-center.service';
import {
  submitReferralResults,
  maybeAutoSubmitResults,
  getLabProfile,
  saveLabProfile,
  labProfileKey,
  resolveLabIdentity,
  describeLabRepoCredentials,
  saveLabRepoApiKey,
  maskedLabRepoApiKey,
  labRepoApiKeySource,
  getActiveRepoLock,
  clearRepoLock,
  lockRemainingMs,
  syncReferralResultsFromProvider,
  cancelReferralResultsFromProvider,
  LabResultsError,
  type LabProfile,
} from '../services/lab-results.service';
import {
  syncCenterDocuments,
  isDocumentsApiConfigured,
} from '../services/documents-sync.service';
import {
  analyzeReferralResults,
  ReferralAnalysisError,
} from '../services/referral-analysis.service';
import {
  createFinancePaymentOrder,
  retrieveVivaTransaction,
  getVivaWebhookKey,
  parseVivaWebhookEvent,
  isVivaTransactionPaid,
  describeVivaError,
  getVivaEnvironment,
  getGlobalVivaConfig,
  getVivaFrontendUrl,
  getVivaConfigForEntry,
  isVivaConfigComplete,
  hasVivaConfig,
  getAllVivaConfigs,
  VIVA_MIN_AMOUNT,
  type VivaTransaction,
} from '../services/viva.service';
import {
  HapioError,
  createBookingForAppointment,
  updateBookingForAppointment,
  cancelBookingIfExists,
  getHapioConfig,
  isHapioConfigured,
  getProject,
  listLocations,
  listServices,
  listResources,
  listBookings,
  getBookableSlots,
  toBookingSummary,
  setupHapioProject,
  syncBookingsToAppointments,
  updateServiceSettings,
  selectResource,
  createResource,
  parseHapioDuration,
} from '../services/hapio.service';
import { runAppointmentReminders } from '../services/reminders.service';
import {
  getOrCreateBookingToken,
  rotateBookingToken,
  resolveBookingToken,
  attributeBooking,
  getClinicNameForUser,
} from '../services/booking-links.service';

// ============================================================
// Express API Server
// ============================================================

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
/** Upload επισυναπτόμενων παραπεμπτικού (PDF) — έως 20MB */
const uploadPdf = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const mlEngine = new MLEngine();

/** Πραγματική εξωτερική IP του χρήστη (για το header X-DOCTOR-IP του φορέα) */
function clientIp(req: Request): string | undefined {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  const ip = (raw || req.ip || '').trim().replace(/^::ffff:/, '');
  if (!ip || ip === '::1' || ip === '127.0.0.1') return undefined;
  return ip;
}

/** Μετάφραση σφάλματος Hapio σε απάντηση HTTP */
function sendHapioError(res: Response, error: unknown, fallbackStatus = 502): void {
  if (error instanceof HapioError) {
    let status = fallbackStatus;
    if (error.code === 'NOT_CONFIGURED') status = 503;
    else if (error.status === 404) status = 404;
    else if (error.status === 403) status = 403;
    else if (error.status === 422) status = 422;
    else if (error.status && error.status >= 400 && error.status < 500) status = error.status;

    res.status(status).json({
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    });
    return;
  }
  res.status(500).json({ error: (error as any)?.message || 'Σφάλμα Hapio' });
}

/** Αν η αυτόματη αποστολή ραντεβού στο Hapio είναι ενεργή (default: ναι) */
function hapioAutoPushEnabled(): boolean {
  const flag = (process.env.HAPIO_AUTO_PUSH || '').trim().toLowerCase();
  return flag !== 'false' && flag !== '0' && flag !== 'off';
}

/**
 * Άντληση στοιχείων χρήστη από τον φορέα κατά το login.
 * Δεν ρίχνει ποτέ το login — επιστρέφει μόνο την κατάσταση συγχρονισμού.
 */
async function syncOnLogin(userId: string, doctorIp?: string) {
  try {
    const state = await dbService.getEfulfillmentState(userId);
    if (!state.hasCredentials) {
      return { configured: isEfulfillmentConfigured(), hasCredentials: false };
    }

    // Καταγραφή της τρέχουσας IP ώστε να χρησιμοποιείται στο X-DOCTOR-IP
    if (doctorIp) {
      const creds = await dbService.getEfulfillmentCredentials(userId);
      if (creds) {
        await dbService.saveEfulfillmentCredentials(userId, {
          username: creds.username,
          passwordEnc: encryptSecret(creds.password),
          doctorIp,
        });
      }
    }

    const result = await ensureFreshConnection(userId);
    return {
      configured: isEfulfillmentConfigured(),
      hasCredentials: true,
      synced: Boolean(result?.ok),
      error: result && !result.ok ? result.error : undefined,
      code: result && !result.ok ? result.code : undefined,
    };
  } catch (err: any) {
    console.warn('E-fulfillment sync on login failed:', err?.message || err);
    return { configured: isEfulfillmentConfigured(), hasCredentials: true, error: String(err?.message || err) };
  }
}

// Middleware
app.use(cors(corsOptions));

// Better Auth native endpoints (π.χ. /api/better-auth/ok)
// Πρέπει να μπει πριν το express.json() ώστε να μη καταναλώνεται το raw body.
app.all('/api/better-auth/*', (req: Request, res: Response) => {
  toNodeHandler(getAuth())(req, res);
});

app.use(express.json({ limit: '10mb' }));
app.use(requestLogger);
app.use(rateLimiter(200, 60000)); // 200 requests per minute

// ============================================================
// AUTH ROUTES (public)
// ============================================================

/** Εγγραφή νέου χρήστη */
app.post('/api/auth/register', async (req: Request, res: Response) => {
  try {
    const { email, password, displayName, role } = req.body;

    if (!email || !password || !displayName) {
      res.status(400).json({
        error: 'Απαιτούνται email, password και displayName',
        code: 'VALIDATION_ERROR',
      });
      return;
    }

    if (password.length < 6) {
      res.status(400).json({
        error: 'Ο κωδικός πρέπει να έχει τουλάχιστον 6 χαρακτήρες',
        code: 'WEAK_PASSWORD',
      });
      return;
    }

    // Οι διαχειριστές δεν δημιουργούνται από τη δημόσια φόρμα εγγραφής.
    // Μόνο το bootstrap script (create-admin) μπορεί να ορίσει ρόλο admin.
    const assignedRole = (role === 'lab_technician' ? 'lab_technician' : 'doctor') as
      | 'doctor'
      | 'lab_technician';

    // Δημιουργία χρήστη στο Better Auth (πίνακας "user" στη Neon)
    // Το role δεν περνά από το body για λόγους ασφαλείας — ορίζεται server-side.
    const { headers, response } = await getAuth().api.signUpEmail({
      body: { email, password, name: displayName },
      returnHeaders: true,
    });

    const userProfile =
      (await dbService.updateUserProfile(response.user.id, { role: assignedRole })) || {
        uid: response.user.id,
        id: response.user.id,
        email,
        displayName,
        role: assignedRole,
        createdAt: new Date().toISOString(),
      };

    // Το bearer plugin επιστρέφει το session token σε αυτό το header.
    // Fallback στο token του body (raw session token) — και τα δύο είναι έγκυρα.
    const token = headers.get('set-auth-token') || (response as any).token || '';

    if (!token) {
      console.warn('Register: δεν εκδόθηκε session token');
      res.status(500).json({
        error: 'Δεν εκδόθηκε session token — δοκιμάστε ξανά',
        code: 'TOKEN_MISSING',
      });
      return;
    }

    res.status(201).json({
      user: userProfile,
      token,
      message: 'Επιτυχής εγγραφή',
    });
  } catch (error: any) {
    const message =
      error?.body?.code === 'USER_ALREADY_EXISTS' || error?.status === 'UNPROCESSABLE_ENTITY'
        ? 'Το email χρησιμοποιείται ήδη'
        : error?.body?.message || error?.message || 'Σφάλμα εγγραφής';

    res.status(400).json({
      error: message,
      code: error?.body?.code || 'REGISTRATION_ERROR',
    });
  }
});

/** Login μέσω Better Auth (Neon PostgreSQL) — επιστρέφει bearer session token */
app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({
        error: 'Απαιτούνται email και password',
        code: 'VALIDATION_ERROR',
      });
      return;
    }

    const { headers, response } = await getAuth().api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });

    // Προφίλ από τον πίνακα "user" (ρόλος, όνομα)
    let profile;
    try {
      profile = await dbService.getUserProfileByEmail(email);

      if (!profile) {
        profile = await dbService.saveUserProfile({
          uid: response.user.id,
          id: response.user.id,
          email: response.user.email,
          displayName: response.user.name,
          role: 'doctor',
          createdAt: new Date().toISOString(),
        });
      }
    } catch (err: any) {
      console.warn('Login profile lookup failed:', err?.message || err);
      res.status(503).json({
        error: 'Προσωρινό σφάλμα βάσης — δοκιμάστε ξανά',
        code: 'DB_UNAVAILABLE',
      });
      return;
    }

    // Header του bearer plugin, με fallback στο token του body.
    const token = headers.get('set-auth-token') || (response as any).token || '';

    if (!token) {
      console.warn('Login: δεν εκδόθηκε session token');
      res.status(500).json({
        error: 'Δεν εκδόθηκε session token — δοκιμάστε ξανά',
        code: 'TOKEN_MISSING',
      });
      return;
    }

    // Άντληση στοιχείων χρήστη από τον φορέα (e-Prescription) σε κάθε είσοδο.
    // Δεν μπλοκάρει/χαλάει το login — τα σφάλματα καταγράφονται στο state.
    const efulfillment = await syncOnLogin(profile.id || profile.uid, clientIp(req));

    res.json({
      user: profile,
      token,
      efulfillment,
      message: 'Επιτυχής σύνδεση',
    });
  } catch (error: any) {
    res.status(401).json({
      error: 'Λάθος email ή κωδικός',
      code: 'LOGIN_ERROR',
    });
  }
});

/**
 * Admin login — μόνο για διαχειριστές.
 * Είναι ξεχωριστό endpoint ώστε το admin app να μην μπορεί να συνδεθεί
 * με λογαριασμό γιατρού/τεχνικού, ακόμη κι αν κάποιος καλέσει το API χειροκίνητα.
 */
app.post('/api/auth/admin/login', async (req: Request, res: Response) => {
  let issuedToken = '';

  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({
        error: 'Απαιτούνται email και password',
        code: 'VALIDATION_ERROR',
      });
      return;
    }

    const { headers, response } = await getAuth().api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });

    issuedToken = headers.get('set-auth-token') || (response as any).token || '';

    if (!issuedToken) {
      console.warn('Admin login: δεν εκδόθηκε session token');
      res.status(500).json({
        error: 'Δεν εκδόθηκε session token — δοκιμάστε ξανά',
        code: 'TOKEN_MISSING',
      });
      return;
    }

    // Αν η ανάγνωση του προφίλ αποτύχει προσωρινά, δεν πρέπει να εμφανιστεί
    // «λάθος κωδικός» ούτε να σβηστεί το token στον client.
    let profile;
    try {
      profile = await dbService.getUserProfileByEmail(response.user.email);
    } catch (err: any) {
      console.warn('Admin login profile lookup failed:', err?.message || err);
      res.status(503).json({
        error: 'Προσωρινό σφάλμα βάσης — δοκιμάστε ξανά',
        code: 'DB_UNAVAILABLE',
      });
      return;
    }

    if (!profile || profile.role !== 'admin') {
      // Ακύρωση του session που μόλις δημιουργήθηκε — δεν επιτρέπεται σε μη-admin.
      const pool = getAuthPool();
      if (pool && issuedToken) {
        await pool.query('DELETE FROM neon_auth."session" WHERE token = $1', [issuedToken]);
      }

      res.status(403).json({
        error: 'Η πρόσβαση είναι μόνο για διαχειριστές',
        code: 'ADMIN_ONLY',
      });
      return;
    }

    res.json({
      user: profile,
      token: issuedToken,
      message: 'Επιτυχής σύνδεση διαχειριστή',
    });
  } catch {
    res.status(401).json({
      error: 'Λάθος email ή κωδικός',
      code: 'LOGIN_ERROR',
    });
  }
});

/** Επαλήθευση session διαχειριστή (χρησιμοποιείται από το admin app) */
app.get('/api/auth/admin/me', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  res.json({
    user: {
      uid: req.user!.uid,
      id: req.user!.authUserId,
      email: req.user!.email,
      displayName: req.user!.displayName,
      role: req.user!.role,
    },
  });
});

/** Λήψη προφίλ τρέχοντος χρήστη */
app.get('/api/auth/me', authMiddleware(), async (req: Request, res: Response) => {
  try {
    let profile = await dbService.getUserProfileByEmail(req.user!.email);

    // Χρήστης του Better Auth χωρίς προφίλ (π.χ. εγγραφή από native endpoint)
    if (!profile) {
      profile = await dbService.saveUserProfile({
        uid: req.user!.uid,
        id: req.user!.authUserId,
        email: req.user!.email,
        displayName: req.user!.displayName,
        role: (req.user!.role as 'doctor' | 'lab_technician' | 'admin') || 'doctor',
        createdAt: new Date().toISOString(),
      });
    }

    res.json({ user: profile });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ανανέωση session token */
app.post('/api/auth/refresh', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const session = await getAuthSession(req);
    if (!session) {
      res.status(401).json({ error: 'Μη έγκυρο session', code: 'AUTH_INVALID' });
      return;
    }
    res.json({ token: session.session.token });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ενημέρωση προφίλ χρήστη */
app.put('/api/auth/profile', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { displayName, language, theme } = req.body;
    const updates: { displayName?: string; language?: string; theme?: string } = {};

    if (displayName !== undefined) {
      if (typeof displayName !== 'string' || displayName.trim().length < 2) {
        res.status(400).json({
          error: 'Το όνομα πρέπει να έχει τουλάχιστον 2 χαρακτήρες',
          code: 'VALIDATION_ERROR',
        });
        return;
      }
      updates.displayName = displayName.trim();
    }

    if (language !== undefined) {
      if (language !== 'el' && language !== 'en') {
        res.status(400).json({
          error: 'Μη έγκυρη γλώσσα (επιτρέπονται: el, en)',
          code: 'VALIDATION_ERROR',
        });
        return;
      }
      updates.language = language;
    }

    if (theme !== undefined) {
      if (theme !== 'light' && theme !== 'dark' && theme !== 'system') {
        res.status(400).json({
          error: 'Μη έγκυρο θέμα (επιτρέπονται: light, dark, system)',
          code: 'VALIDATION_ERROR',
        });
        return;
      }
      updates.theme = theme;
    }

    if (Object.keys(updates).length === 0) {
      res.status(400).json({
        error: 'Δεν δόθηκαν πεδία προς ενημέρωση',
        code: 'VALIDATION_ERROR',
      });
      return;
    }

    // Ενημέρωση προφίλ στον πίνακα "user" (κοινά πεδία με το Better Auth)
    const updated = await dbService.updateUserProfile(
      req.user!.authUserId || req.user!.uid,
      updates
    );

    res.json({
      message: 'Το προφίλ ενημερώθηκε επιτυχώς',
      user: updated,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// E-FULFILLMENT ROUTES (e-Prescription / ΗΔΙΚΑ)
// ============================================================

/**
 * Κατάσταση σύνδεσης με τον φορέα + αποθηκευμένα στοιχεία χρήστη.
 * Ανανεώνει αυτόματα αν πέρασαν 20 ώρες από την τελευταία επιτυχή άντληση.
 */
app.get('/api/efulfillment/me', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const userId = req.user!.authUserId || req.user!.uid;

    if (!isEfulfillmentConfigured()) {
      res.status(503).json({
        error: 'Το E-Fulfillment API δεν έχει ρυθμιστεί (λείπει EFULFILLMENT_API_KEY)',
        code: 'NOT_CONFIGURED',
      });
      return;
    }

    const state = await dbService.getEfulfillmentState(userId);
    if (!state.hasCredentials) {
      res.json({
        hasCredentials: false,
        profile: null,
        lastSyncAt: null,
        message: 'Δεν έχουν αποθηκευτεί στοιχεία σύνδεσης φορέα',
      });
      return;
    }

    // Ανανέωση αν χρειάζεται (24ωρο όριο φορέα — ανανεώνουμε στις 20 ώρες)
    const result = await ensureFreshConnection(userId);
    const fresh = await dbService.getEfulfillmentState(userId);

    const lastSync = fresh.lastSyncAt ? new Date(fresh.lastSyncAt) : null;
    res.json({
      hasCredentials: true,
      username: fresh.username,
      lastSyncAt: fresh.lastSyncAt,
      lastAttemptAt: fresh.lastAttemptAt,
      lastError: fresh.lastError,
      expiresAt: lastSync ? new Date(lastSync.getTime() + CONNECTION_TTL_MS).toISOString() : null,
      nextRefreshAt: lastSync
        ? new Date(lastSync.getTime() + REFRESH_INTERVAL_MS).toISOString()
        : null,
      profile: fresh.profile,
      synced: Boolean(result?.ok),
      refreshError: result && !result.ok ? result.error : null,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Αποθήκευση στοιχείων σύνδεσης φορέα + άμεση άντληση */
app.put('/api/efulfillment/credentials', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const userId = req.user!.authUserId || req.user!.uid;
    const { username, password } = req.body;

    if (!username || typeof username !== 'string' || username.trim().length < 2) {
      res.status(400).json({ error: 'Απαιτείται username φορέα', code: 'VALIDATION_ERROR' });
      return;
    }
    if (!password || typeof password !== 'string' || password.length < 4) {
      res.status(400).json({ error: 'Απαιτείται password φορέα', code: 'VALIDATION_ERROR' });
      return;
    }

    await dbService.saveEfulfillmentCredentials(userId, {
      username: username.trim(),
      passwordEnc: encryptSecret(password),
      doctorIp: clientIp(req),
    });

    const result = await syncUser(userId, { force: true });

    if (!result.ok) {
      res.status(502).json({
        error: result.error || 'Αποτυχία σύνδεσης με τον φορέα',
        code: result.code || 'EFULFILLMENT_ERROR',
      });
      return;
    }

    res.json({
      message: 'Τα στοιχεία αποθηκεύτηκαν και η σύνδεση με τον φορέα ολοκληρώθηκε',
      profile: result.data,
      syncedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Χειροκίνητη ανανέωση (force) */
app.post('/api/efulfillment/refresh', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const userId = req.user!.authUserId || req.user!.uid;
    const result = await syncUser(userId, { force: true });

    if (!result.ok) {
      res.status(502).json({
        error: result.error || 'Αποτυχία ανανέωσης σύνδεσης',
        code: result.code || 'EFULFILLMENT_ERROR',
      });
      return;
    }

    res.json({
      message: 'Η σύνδεση με τον φορέα ανανεώθηκε',
      profile: result.data,
      syncedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Διαγραφή αποθηκευμένων στοιχείων φορέα */
app.delete('/api/efulfillment/credentials', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const userId = req.user!.authUserId || req.user!.uid;
    await dbService.deleteEfulfillmentCredentials(userId);
    res.json({ message: 'Τα στοιχεία σύνδεσης φορέα διαγράφηκαν' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Αναζήτηση παραπεμπτικών ασθενή με ΑΜΚΑ (GET /api/me/referrals/nopaper).
 * Χρησιμοποιεί τα αποθηκευμένα credentials και το unitId από τα στοιχεία χρήστη.
 */
app.get(
  '/api/efulfillment/patients/:amka/referrals',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const amkaParam = String(req.params.amka || '').trim();

      if (!/^\d{11}$/.test(amkaParam)) {
        res.status(400).json({
          error: 'Το ΑΜΚΑ πρέπει να αποτελείται από 11 ψηφία',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const result = await searchReferralsByAmka(userId, amkaParam, {
        pin: typeof req.query.pin === 'string' ? req.query.pin : undefined,
        page: req.query.page ? Number(req.query.page) : undefined,
        size: req.query.size ? Number(req.query.size) : undefined,
        from: typeof req.query.from === 'string' ? req.query.from : undefined,
        to: typeof req.query.to === 'string' ? req.query.to : undefined,
        unitId: req.query.unitId ? Number(req.query.unitId) : undefined,
      });

      if (!result.ok) {
        res.status(result.code === 'AUTH' ? 401 : 502).json({
          error: result.error,
          code: result.code || 'EFULFILLMENT_ERROR',
        });
        return;
      }

      // Υπάρχων ασθενής στη βάση για αυτό το ΑΜΚΑ;
      const existing = await dbService.findPatientByAmka(amkaParam);

      // Φιλτράρισμα παραπεμπτικών που έχουν ήδη εισαχθεί (έλεγχος με barcode)
      const all = result.data!.referrals;
      const imported = await dbService.listImportedReferralBarcodes(
        all.map(r => r.barcode)
      );
      const referrals = all.filter(r => !imported.has(r.barcode));

      res.json({
        ...result.data,
        referrals,
        total: referrals.length,
        alreadyImportedCount: all.length - referrals.length,
        amka: amkaParam,
        existingPatient: existing
          ? {
              id: existing.id,
              firstName: existing.firstName,
              lastName: existing.lastName,
              dateOfBirth: existing.dateOfBirth,
              gender: existing.gender,
            }
          : null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/**
 * Εισαγωγή επιλεγμένων παραπεμπτικών: δημιουργεί (ή βρίσκει) τον ασθενή,
 * ανοίγει επίσκεψη «Άυλη συνταγογράφηση» για σήμερα και καταχωρεί τα παραπεμπτικά.
 */
app.post(
  '/api/efulfillment/import-referrals',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const { amka, referrals, patient } = req.body;

      if (!amka || !/^\d{11}$/.test(String(amka).trim())) {
        res.status(400).json({
          error: 'Απαιτείται έγκυρο ΑΜΚΑ (11 ψηφία)',
          code: 'VALIDATION_ERROR',
        });
        return;
      }
      if (!Array.isArray(referrals) || referrals.length === 0) {
        res.status(400).json({
          error: 'Δεν επιλέχθηκαν παραπεμπτικά',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      // Βεβαιώσου ότι η σύνδεση με τον φορέα είναι ενεργή
      await ensureFreshConnection(userId);

      const result = await importReferralsAsVisit({
        amka: String(amka).trim(),
        referrals,
        patient,
        doctorId: req.user!.uid,
        userId,
      });

      const messages = [
        result.patientCreated
          ? 'Δημιουργήθηκε ο ασθενής, η επίσκεψη και τα παραπεμπτικά'
          : 'Δημιουργήθηκε η επίσκεψη και καταχωρήθηκαν τα παραπεμπτικά',
      ];
      if (result.expired.length > 0) {
        messages.push(
          `Παραλείφθηκαν ${result.expired.length} ληγμένα παραπεμπτικά (${result.expired.join(', ')})`
        );
      }

      res.status(201).json({
        message: messages.join(' · '),
        patient: result.patient,
        patientCreated: result.patientCreated,
        visit: result.visit,
        referrals: result.referrals,
        skipped: result.skipped,
        expired: result.expired,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

// ── Admin: ρύθμιση E-Fulfillment (Api-Key / Base URL) ──

/** Κατάσταση ρύθμισης (το Api-Key εμφανίζεται μασκαρισμένο) */
app.get(
  '/api/admin/efulfillment/config',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    try {
      const dbApiKey = await dbService.getSetting('EFULFILLMENT_API_KEY');
      const dbBaseUrl = await dbService.getSetting('EFULFILLMENT_BASE_URL');
      const apiKey = dbApiKey || process.env.EFULFILLMENT_API_KEY || '';
      const baseUrl = dbBaseUrl || process.env.EFULFILLMENT_BASE_URL || '';

      res.json({
        baseUrl,
        apiKeyMasked: apiKey ? `${apiKey.slice(0, 4)}…${apiKey.slice(-4)}` : null,
        apiKeySource: dbApiKey ? 'database' : process.env.EFULFILLMENT_API_KEY ? 'env' : 'none',
        refreshHours: REFRESH_INTERVAL_MS / 3600000,
        ttlHours: CONNECTION_TTL_MS / 3600000,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Ενημέρωση Api-Key / Base URL (αποθηκεύεται στη βάση, υπερισχύει του env) */
app.put(
  '/api/admin/efulfillment/config',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const { apiKey, baseUrl } = req.body;

      if (apiKey !== undefined && apiKey !== null && apiKey !== '') {
        if (typeof apiKey !== 'string' || apiKey.trim().length < 8) {
          res.status(400).json({ error: 'Μη έγκυρο Api-Key', code: 'VALIDATION_ERROR' });
          return;
        }
        await dbService.setSetting('EFULFILLMENT_API_KEY', apiKey.trim());
        process.env.EFULFILLMENT_API_KEY = apiKey.trim();
      }

      if (baseUrl !== undefined && baseUrl !== null && baseUrl !== '') {
        if (typeof baseUrl !== 'string' || !/^https?:\/\//i.test(baseUrl.trim())) {
          res.status(400).json({ error: 'Μη έγκυρο Base URL', code: 'VALIDATION_ERROR' });
          return;
        }
        await dbService.setSetting('EFULFILLMENT_BASE_URL', baseUrl.trim().replace(/\/+$/, ''));
        process.env.EFULFILLMENT_BASE_URL = baseUrl.trim().replace(/\/+$/, '');
      }

      res.json({ message: 'Οι ρυθμίσεις αποθηκεύτηκαν' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Δοκιμή του Api-Key με τα αποθηκευμένα credentials (προαιρετικά συγκεκριμένου χρήστη) */
app.post(
  '/api/admin/efulfillment/test',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      let userId = req.user!.authUserId || req.user!.uid;
      const requestedUserId =
        typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';

      if (requestedUserId) {
        const profile = await dbService.getUserProfile(requestedUserId);
        if (!profile) {
          res.status(404).json({ ok: false, error: 'Ο χρήστης δεν βρέθηκε', code: 'USER_NOT_FOUND' });
          return;
        }
        userId = profile.id || profile.uid;
      }

      const creds = await dbService.getEfulfillmentCredentials(userId);
      const result = await testApiKey(creds || undefined);

      if (!result.ok) {
        res.status(result.code === 'NO_CREDENTIALS' ? 400 : 502).json({
          ok: false,
          error: result.error,
          code: result.code,
          inconclusive: result.inconclusive ?? false,
        });
        return;
      }
      res.json({ ok: true, message: 'Το Api-Key είναι έγκυρο' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/**
 * Άντληση παραπεμπτικού προς εκτέλεση με barcode
 * (GET /api/referrals/{barcode}/unit/{unitId}/dispense).
 * Επιστρέφει το παραπεμπτικό, τις εξετάσεις του και αν έχει ήδη καταχωρηθεί.
 */
app.get(
  '/api/efulfillment/referrals/:barcode',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const barcode = String(req.params.barcode || '').trim();

      if (barcode.length < 4) {
        res.status(400).json({ error: 'Μη έγκυρο barcode', code: 'VALIDATION_ERROR' });
        return;
      }

      const result = await searchReferralByBarcode(userId, barcode, {
        unitId: typeof req.query.unitId === 'string' ? req.query.unitId : undefined,
      });

      if (!result.ok) {
        const status = result.code === 'AUTH' ? 401 : result.code === 'NO_REFERRAL' ? 404 : 502;
        res.status(status).json({
          error: result.error,
          code: result.code || 'EFULFILLMENT_ERROR',
        });
        return;
      }

      res.json(result.data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/**
 * Καταχώρηση παραπεμπτικού από barcode: εκτελεί στον φορέα τις επιλεγμένες
 * εξετάσεις (POST /api/referrals/{barcode}/dispense) και δημιουργεί νέα
 * επίσκεψη «Άυλη συνταγογράφηση».
 *
 * Body: { barcode, referral, selectedLineIds: string[] }
 */
app.post(
  '/api/efulfillment/import-referral',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const { barcode, referral, selectedLineIds } = req.body;

      if (!barcode || String(barcode).trim().length < 4) {
        res.status(400).json({ error: 'Απαιτείται έγκυρο barcode', code: 'VALIDATION_ERROR' });
        return;
      }
      if (!referral || typeof referral !== 'object') {
        res.status(400).json({
          error: 'Απαιτούνται τα στοιχεία του παραπεμπτικού',
          code: 'VALIDATION_ERROR',
        });
        return;
      }
      if (!Array.isArray(selectedLineIds) || selectedLineIds.length === 0) {
        res.status(400).json({
          error: 'Επιλέξτε τουλάχιστον μία εξέταση προς εκτέλεση',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const result = await executeAndImportReferral(userId, {
        barcode: String(barcode).trim(),
        referral,
        selectedLineIds: selectedLineIds.map(String),
        doctorId: req.user!.uid,
      });

      if (!result.ok) {
        const status =
          result.code === 'ALREADY_IMPORTED' || result.code === 'ALREADY_EXECUTED'
            ? 409
            : result.code === 'EXPIRED' || result.code === 'FULL_ONLY' || result.code === '2018'
            ? 422
            : result.code === 'NO_REFERRAL'
            ? 404
            : result.code === 'AUTH'
            ? 401
            : 502;
        res.status(status).json({
          error: result.error,
          code: result.code || 'IMPORT_ERROR',
        });
        return;
      }

      const { data } = result;
      const exec = data.execution;

      res.status(201).json({
        message:
          `Δημιουργήθηκε νέα επίσκεψη «${IMPORT_VISIT_REASON}» με το παραπεμπτικό ` +
          `${String(barcode).trim()}` +
          (exec?.alreadyExecuted
            ? ` · Το παραπεμπτικό ήταν ήδη εκτελεσμένο στον φορέα (2019) — ` +
              `καταχωρήθηκαν ${data.exams.length} εξέταση(εις) ως εκτελεσμένες`
            : exec
            ? ` · Εκτελέστηκαν ${exec.executedLineIds.length} εξετάσεις ` +
              `(${exec.fullExecution ? 'ολική' : 'μερική'} εκτέλεση)`
            : data.exams.length > 0
            ? ` και ${data.exams.length} εξέταση(εις)`
            : '') +
          (data.patientShare
            ? ` · Συμμετοχή ασθενούς ${data.patientShare.amount.toFixed(2)} € καταχωρήθηκε στο Ταμείο`
            : '') +
          (data.payerShare
            ? ` · Αποζημίωση φορέα ${data.payerShare.amount.toFixed(2)} € καταχωρήθηκε στο Ταμείο`
            : ''),
        patient: data.patient,
        patientCreated: data.patientCreated,
        visit: data.visit,
        referral: data.referral,
        exams: data.exams,
        execution: exec ?? null,
        patientShare: data.patientShare ?? null,
        payerShare: data.payerShare ?? null,
      });
    } catch (error: any) {
      const message = String(error?.message || '');
      const isDuplicate = message.includes('έχει ήδη καταχωρηθεί');
      const isExpired = message.includes('έχει λήξει');
      res.status(isDuplicate ? 409 : isExpired ? 422 : 500).json({
        error: message,
        code: isDuplicate ? 'ALREADY_IMPORTED' : isExpired ? 'EXPIRED' : 'IMPORT_ERROR',
      });
    }
  }
);

/**
 * Αποχαρακτηρισμός εκτέλεσης παραπεμπτικού.
 *
 * `POST /api/efulfillment/referrals/:id/cancel`
 * - Ολική εκτέλεση → `…/dispense/cancel`
 * - Μερική εκτέλεση → `…/dispense/cancel-part/{executionNo}`
 *
 * Δεν επιτρέπεται όταν έχουν καταχωρηθεί αποτελέσματα σε εξετάσεις.
 */
app.post(
  '/api/efulfillment/referrals/:id/cancel',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const referralId = String(req.params.id || '').trim();

      if (!referralId) {
        res.status(400).json({ error: 'Απαιτείται αναγνωριστικό παραπεμπτικού', code: 'VALIDATION_ERROR' });
        return;
      }

      const outcome = await cancelImportedReferral(userId, referralId);

      res.json({
        message: outcome.cancellation.fullCancellation
          ? `Η ολική εκτέλεση του παραπεμπτικού ${outcome.cancellation.barcode} ακυρώθηκε`
          : `Η μερική εκτέλεση του παραπεμπτικού ${outcome.cancellation.barcode} ακυρώθηκε`,
        referral: outcome.referral,
        exams: outcome.exams,
        cancellation: outcome.cancellation,
      });
    } catch (error: any) {
      const code = error?.code as string | undefined;
      const status =
        code === 'RESULTS_ENTERED'
          ? 409
          : code === 'NOT_EXECUTED' || code === 'NO_EXECUTION_NO'
          ? 422
          : code === 'NOT_FOUND'
          ? 404
          : code === 'AUTH' || code === '601' || code === '603'
          ? 401
          : 502;
      res.status(status).json({
        error: error?.message || 'Σφάλμα ακύρωσης εκτέλεσης',
        code: code || 'CANCEL_FAILED',
      });
    }
  }
);

// ========== BOOKING LINKS (προσωπικό link online ραντεβού) ==========

/** Το προσωπικό link του συνδεδεμένου χρήστη */
app.get('/api/booking-link', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Απαιτείται αυθεντικοποίηση', code: 'AUTH_REQUIRED' });
      return;
    }
    const token = await getOrCreateBookingToken(uid);
    const profile = await dbService.getUserProfile(uid);
    res.json({
      token,
      owner: { uid, displayName: profile?.displayName || profile?.email || '' },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ανανέωση του προσωπικού link (ακυρώνει το παλιό) */
app.post('/api/booking-link/rotate', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: 'Απαιτείται αυθεντικοποίηση', code: 'AUTH_REQUIRED' });
      return;
    }
    const token = await rotateBookingToken(uid);
    res.json({ token, message: 'Το link ανανεώθηκε — το παλιό δεν ισχύει πλέον.' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Το link online ραντεβού συγκεκριμένου χρήστη (admin) */
app.get(
  '/api/admin/users/:uid/booking-link',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const uid = profile.uid;
      const token = await getOrCreateBookingToken(uid);

      res.json({
        token,
        user: {
          uid: profile.uid,
          email: profile.email,
          displayName: profile.displayName,
        },
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Ανανέωση του link online ραντεβού συγκεκριμένου χρήστη (admin) */
app.post(
  '/api/admin/users/:uid/booking-link/rotate',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const uid = profile.uid;
      const token = await rotateBookingToken(uid);

      console.log(
        `🔗 [Admin] ${req.user!.email} ανανέωσε το link ραντεβού του χρήστη ${profile.email}`
      );

      res.json({
        token,
        message: 'Το link ανανεώθηκε — το παλιό δεν ισχύει πλέον.',
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Λίστα με τα links όλων των χρηστών (admin) */
app.get(
  '/api/admin/booking-links',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    try {
      const users = await dbService.listUsers();
      const links = await Promise.all(
        users.map(async user => ({
          uid: user.uid,
          displayName: user.displayName || user.email,
          email: user.email,
          role: user.role,
          token: await getOrCreateBookingToken(user.uid),
        }))
      );
      res.json({ links, total: links.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Δημόσιος έλεγχος token (για το booking app) — δεν εκθέτει uid */
app.get('/api/public/booking-link/:token', async (req: Request, res: Response) => {
  try {
    const uid = await resolveBookingToken(req.params.token);

    if (!uid) {
      res.status(404).json({ valid: false, error: 'Μη έγκυρο link' });
      return;
    }

    const [profile, clinicName] = await Promise.all([
      dbService.getUserProfile(uid),
      getClinicNameForUser(uid),
    ]);

    res.json({
      valid: true,
      owner: { displayName: profile?.displayName || 'Medisend' },
      clinicName,
    });
  } catch (error: any) {
    res.status(500).json({ valid: false, error: error.message });
  }
});

/**
 * Δημόσια καταγραφή προέλευσης κράτησης (από το booking app).
 * Το token είναι το μυστικό· δεν απαιτείται login.
 */
app.post('/api/public/booking-attribution', async (req: Request, res: Response) => {
  try {
    const token = String(req.body?.token || '').trim();
    const bookingId = String(req.body?.bookingId || '').trim();

    if (!token || !bookingId) {
      res.status(400).json({ error: 'Απαιτούνται token και bookingId', code: 'MISSING_FIELDS' });
      return;
    }

    const uid = await attributeBooking(token, bookingId);
    if (!uid) {
      res.status(404).json({ error: 'Μη έγκυρο link', code: 'INVALID_TOKEN' });
      return;
    }

    res.json({ ok: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== REMINDERS (υπενθυμίσεις ραντεβού) ==========

/**
 * Εκτελεί τις υπενθυμίσεις (24h email+SMS, 3h email).
 * Καλείται από εξωτερικό scheduler με header `x-cron-secret`, ή από admin.
 */
app.post('/api/reminders/run', authMiddleware(true), async (req: Request, res: Response) => {
  const secret = (process.env.REMINDER_CRON_SECRET || '').trim();
  const provided = String(req.headers['x-cron-secret'] || '').trim();

  const cronOk = Boolean(secret) && provided === secret;
  const adminOk = req.user?.role === 'admin';

  if (!cronOk && !adminOk) {
    if (!secret) {
      res.status(503).json({
        error: 'Οι υπενθυμίσεις δεν είναι ρυθμισμένες (λείπει REMINDER_CRON_SECRET)',
        code: 'NOT_CONFIGURED',
      });
      return;
    }
    res.status(403).json({ error: 'Μη έγκυρο cron secret', code: 'FORBIDDEN' });
    return;
  }

  try {
    const result = await runAppointmentReminders();
    res.json({ message: 'Οι υπενθυμίσεις εκτελέστηκαν', ...result });
  } catch (error: any) {
    res.status(500).json({ error: error?.message || 'Σφάλμα υπενθυμίσεων' });
  }
});

// ============================================================
// ADMIN ROUTES (admin only)
// ============================================================

/**
 * GET /api/admin/integrations — health checks & usage balances
 * για τις εξωτερικές ενοποιήσεις (ΗΔΥΚΑ, Microanalysi, GNews,
 * Hapio, Brevo, Viva).
 *
 * ?refresh=1 παρακάμπτει το cache των 20s.
 */
app.get(
  '/api/admin/integrations',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const integrations = await checkIntegrations({
        userId: req.user!.uid,
        refresh,
      });

      res.json({ integrations, checkedAt: new Date().toISOString() });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || 'Σφάλμα ελέγχου ενοποιήσεων' });
    }
  }
);

/** Λίστα χρηστών */
app.get(
  '/api/admin/users',  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    try {
      const users = await dbService.listUsers();
      res.json({ users, total: users.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Δημιουργία χρήστη από διαχειριστή */
app.post(
  '/api/admin/users',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const { email, password, displayName, role } = req.body;

      if (!email || !password || !displayName) {
        res.status(400).json({
          error: 'Απαιτούνται email, password και ονοματεπώνυμο',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      if (String(password).length < 8) {
        res.status(400).json({
          error: 'Ο κωδικός πρέπει να έχει τουλάχιστον 8 χαρακτήρες',
          code: 'WEAK_PASSWORD',
        });
        return;
      }

      if (!['doctor', 'lab_technician', 'admin'].includes(role)) {
        res.status(400).json({ error: 'Μη έγκυρος ρόλος', code: 'INVALID_ROLE' });
        return;
      }

      const existing = await dbService.getUserProfileByEmail(email);
      if (existing) {
        res.status(409).json({
          error: 'Το email χρησιμοποιείται ήδη',
          code: 'USER_ALREADY_EXISTS',
        });
        return;
      }

      const { response } = await getAuth().api.signUpEmail({
        body: { email, password, name: displayName },
        returnHeaders: true,
      });

      // Το autoSignIn δημιουργεί session — δεν χρειάζεται για λογαριασμό που
      // δημιουργεί ο διαχειριστής.
      const pool = getAuthPool();
      if (pool) {
        await pool.query('DELETE FROM neon_auth."session" WHERE "userId" = $1', [
          response.user.id,
        ]);
      }

      const profile =
        (await dbService.updateUserProfile(response.user.id, {
          displayName,
          role,
        })) || {
          uid: response.user.id,
          id: response.user.id,
          email,
          displayName,
          role,
          createdAt: new Date().toISOString(),
        };

      res.status(201).json({ user: profile, message: 'Ο χρήστης δημιουργήθηκε' });
    } catch (error: any) {
      const message =
        error?.body?.code === 'USER_ALREADY_EXISTS' ||
        error?.status === 'UNPROCESSABLE_ENTITY'
          ? 'Το email χρησιμοποιείται ήδη'
          : error?.body?.message || error?.message || 'Σφάλμα δημιουργίας χρήστη';

      res.status(400).json({
        error: message,
        code: error?.body?.code || 'USER_CREATE_ERROR',
      });
    }
  }
);

/** Αλλαγή ρόλου χρήστη */
app.put(
  '/api/admin/users/:uid/role',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const { role } = req.body;
      if (!role || !['doctor', 'lab_technician', 'admin'].includes(role)) {
        res.status(400).json({ error: 'Μη έγκυρος ρόλος' });
        return;
      }

      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      // Ασφάλεια: ο διαχειριστής δεν μπορεί να αφαιρέσει τον δικό του ρόλο.
      if (profile.id === req.user!.authUserId || profile.uid === req.user!.uid) {
        res.status(400).json({
          error: 'Δεν μπορείτε να αλλάξετε τον δικό σας ρόλο',
          code: 'SELF_ROLE_CHANGE',
        });
        return;
      }

      await dbService.updateUserProfile(req.params.uid, { role });
      res.json({ message: 'Ο ρόλος ενημερώθηκε επιτυχώς', uid: req.params.uid, role });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Διαγραφή χρήστη */
app.delete(
  '/api/admin/users/:uid',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      // uid = Better Auth user id ή legacy uid
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      // Ασφάλεια: ο διαχειριστής δεν μπορεί να διαγράψει τον εαυτό του.
      if (profile.id === req.user!.authUserId || profile.uid === req.user!.uid) {
        res.status(400).json({
          error: 'Δεν μπορείτε να διαγράψετε τον δικό σας λογαριασμό',
          code: 'SELF_DELETE',
        });
        return;
      }

      await deleteAuthUser(profile.id || profile.uid);
      await dbService.deleteUser(req.params.uid).catch(() => {});
      res.json({ message: 'Ο χρήστης διαγράφηκε επιτυχώς' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

// ── ΗΔΥΚΑ (e-Prescription) credentials ανά χρήστη — admin only ──
//
// Η ρύθμιση username/password του φορέα γίνεται πλέον από το admin console.
// Τα διαπιστευτήρια αποθηκεύονται κρυπτογραφημένα με το ίδιο κλειδί
// (EFULFILLMENT_ENCRYPTION_KEY) και χρησιμοποιούνται από όλες τις ροές.

/** Το κλειδί του χρήστη που χρησιμοποιεί το efulfillment (Better Auth id) */
function efulfillmentUserKey(profile: { id?: string; uid: string }): string {
  return profile.id || profile.uid;
}

app.get(
  '/api/admin/users/:uid/efulfillment',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const userId = efulfillmentUserKey(profile);
      const state = await dbService.getEfulfillmentState(userId);
      const lastSyncAt = state.lastSyncAt ? new Date(state.lastSyncAt) : null;
      const provider = state.profile as any;

      res.json({
        user: {
          uid: profile.uid,
          id: profile.id,
          email: profile.email,
          displayName: profile.displayName,
          role: profile.role,
        },
        apiKeyConfigured: isEfulfillmentConfigured(),
        baseUrl: (process.env.EFULFILLMENT_BASE_URL || 'https://testeps.e-prescription.gr/efulfillment')
          .replace(/\/+$/, ''),
        hasCredentials: state.hasCredentials,
        username: state.username || null,
        lastSyncAt: state.lastSyncAt || null,
        lastAttemptAt: state.lastAttemptAt || null,
        lastError: state.lastError || null,
        expiresAt: lastSyncAt
          ? new Date(lastSyncAt.getTime() + CONNECTION_TTL_MS).toISOString()
          : null,
        connectionTtlHours: Math.round(CONNECTION_TTL_MS / (60 * 60 * 1000)),
        profile: provider
          ? {
              fullName: provider.fullName ?? null,
              amka: provider.amka ?? null,
              afm: provider.afm ?? null,
              organizationName: provider.organizationName ?? null,
              practitionerId: provider.practitionerId ?? null,
              isExamCenter: provider.isExamCenter ?? null,
              canExecuteExam: provider.canExecuteExam ?? null,
              canAddExamResults: provider.canAddExamResults ?? null,
            }
          : null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

app.put(
  '/api/admin/users/:uid/efulfillment',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const { username, password } = req.body;

      if (!username || typeof username !== 'string' || username.trim().length < 2) {
        res.status(400).json({ error: 'Απαιτείται username φορέα', code: 'VALIDATION_ERROR' });
        return;
      }

      if (!password || typeof password !== 'string' || password.length < 4) {
        res.status(400).json({ error: 'Απαιτείται password φορέα', code: 'VALIDATION_ERROR' });
        return;
      }

      if (!isEfulfillmentConfigured()) {
        res.status(503).json({
          error: 'Το EFULFILLMENT_API_KEY δεν έχει οριστεί στο API',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const userId = efulfillmentUserKey(profile);

      // Δεν περνάμε doctorIp: το υπάρχον (από τη σύνδεση του χρήστη) διατηρείται.
      await dbService.saveEfulfillmentCredentials(userId, {
        username: username.trim(),
        passwordEnc: encryptSecret(password),
      });

      console.log(
        `🔐 [Admin] ${req.user!.email} ενημέρωσε τα στοιχεία ΗΔΥΚΑ του χρήστη ${profile.email}`
      );

      const result = await syncUser(userId, { force: true });
      const state = await dbService.getEfulfillmentState(userId);

      if (!result.ok) {
        res.status(502).json({
          error: result.error || 'Αποτυχία σύνδεσης με τον φορέα',
          code: result.code || 'EFULFILLMENT_ERROR',
          saved: true,
          username: state.username || username.trim(),
          hasCredentials: state.hasCredentials,
          lastError: state.lastError || result.error || null,
        });
        return;
      }

      const lastSyncAt = state.lastSyncAt ? new Date(state.lastSyncAt) : new Date();

      res.json({
        message: 'Τα στοιχεία αποθηκεύτηκαν και η σύνδεση με τον φορέα ολοκληρώθηκε',
        saved: true,
        username: state.username || username.trim(),
        hasCredentials: true,
        lastSyncAt: lastSyncAt.toISOString(),
        expiresAt: new Date(lastSyncAt.getTime() + CONNECTION_TTL_MS).toISOString(),
        lastError: null,
        profile: result.data ?? null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

app.post(
  '/api/admin/users/:uid/efulfillment/refresh',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const userId = efulfillmentUserKey(profile);
      const state = await dbService.getEfulfillmentState(userId);

      if (!state.hasCredentials) {
        res.status(400).json({
          error: 'Ο χρήστης δεν έχει αποθηκευμένα στοιχεία σύνδεσης ΗΔΥΚΑ',
          code: 'NO_CREDENTIALS',
        });
        return;
      }

      const result = await syncUser(userId, { force: true });

      if (!result.ok) {
        res.status(502).json({
          error: result.error || 'Αποτυχία ανανέωσης σύνδεσης',
          code: result.code || 'EFULFILLMENT_ERROR',
        });
        return;
      }

      const refreshed = await dbService.getEfulfillmentState(userId);
      const lastSyncAt = refreshed.lastSyncAt ? new Date(refreshed.lastSyncAt) : new Date();

      res.json({
        message: 'Η σύνδεση με τον φορέα ανανεώθηκε',
        lastSyncAt: lastSyncAt.toISOString(),
        expiresAt: new Date(lastSyncAt.getTime() + CONNECTION_TTL_MS).toISOString(),
        profile: result.data ?? null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

app.delete(
  '/api/admin/users/:uid/efulfillment',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      await dbService.deleteEfulfillmentCredentials(efulfillmentUserKey(profile));

      console.log(
        `🧹 [Admin] ${req.user!.email} διέγραψε τα στοιχεία ΗΔΥΚΑ του χρήστη ${profile.email}`
      );

      res.json({ message: 'Τα στοιχεία σύνδεσης ΗΔΥΚΑ διαγράφηκαν' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

// Health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    // Χρήσιμο για γρήγορο έλεγχο του deployment (ποια origins/ρυθμίσεις βλέπει το API).
    config: {
      nodeEnv: process.env.NODE_ENV || null,
      corsOrigins: getAllowedOrigins(),
      trustedOriginsFallback: isDeployed() && (isLocalConfigLeaked() || !hasPublicOrigin()),
      dataDir: DATA_DIR,
      betterAuthUrl: process.env.BETTER_AUTH_URL || null,
    },
    services: {
      parsers: labParserFactory.getSupportedFormats(),
      rulesLoaded: true,
      mlEngine: true,
    },
  });
});

// ========== PATIENTS (protected) ==========

app.get('/api/patients', authMiddleware(true), async (req: Request, res: Response) => {
  try {
    const patients = await dbService.listPatients(req.user?.uid);
    res.json({ patients, total: patients.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/patients/:id', authMiddleware(true), async (req: Request, res: Response) => {
  try {
    const patient = await dbService.getPatient(req.params.id);
    if (!patient) {
      res.status(404).json({ error: 'Ο ασθενής δεν βρέθηκε' });
      return;
    }
    res.json({ patient });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/patients', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const patient = await dbService.savePatient({
      id: req.body.id || `patient_${Date.now()}`,
      ...req.body,
      doctorId: req.user?.uid,
    });
    res.status(201).json({ patient });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/patients/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const patient = await dbService.updatePatient(req.params.id, req.body);
    if (!patient) {
      res.status(404).json({ error: 'Ο ασθενής δεν βρέθηκε' });
      return;
    }
    res.json({ patient });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/patients/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    await dbService.deletePatient(req.params.id);
    res.json({ message: 'Ο ασθενής διαγράφηκε επιτυχώς' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== VISITS (protected) ==========

/** Λίστα επισκέψεων (προαιρετικό φιλτράρισμα ανά ασθενή ή εύρος ημερομηνιών) */
app.get('/api/visits', authMiddleware(true), async (req: Request, res: Response) => {
  try {
    const patientId = req.query.patientId as string | undefined;
    const from = (req.query.from as string) || undefined;
    const to = (req.query.to as string) || undefined;
    const visits = await dbService.listVisits(patientId, req.user?.uid, { from, to });
    res.json({ visits, total: visits.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Λήψη μίας επίσκεψης */
app.get('/api/visits/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const visit = await dbService.getVisit(req.params.id);
    if (!visit) {
      res.status(404).json({ error: 'Η επίσκεψη δεν βρέθηκε' });
      return;
    }
    res.json({ visit });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Δημιουργία νέας επίσκεψης */
app.post('/api/visits', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { patientId, visitDate, reason, diagnosis, notes, status, patientName } = req.body;

    if (!patientId || !visitDate || !reason) {
      res.status(400).json({ error: 'Απαιτούνται patientId, visitDate και reason' });
      return;
    }

    const now = new Date().toISOString();
    const visit: Visit = {
      id: req.body.id || `visit_${Date.now()}`,
      patientId,
      patientName: patientName || '',
      visitDate,
      reason,
      diagnosis: diagnosis || '',
      notes: notes || '',
      doctorId: req.user?.uid,
      status: status || 'scheduled',
      createdAt: now,
      updatedAt: now,
    };

    const saved = await dbService.saveVisit(visit);
    res.status(201).json({ visit: saved });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ενημέρωση επίσκεψης */
app.put('/api/visits/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const visit = await dbService.updateVisit(req.params.id, req.body);
    if (!visit) {
      res.status(404).json({ error: 'Η επίσκεψη δεν βρέθηκε' });
      return;
    }
    res.json({ visit });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Διαγραφή επίσκεψης */
app.delete('/api/visits/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    // Δεν επιτρέπεται διαγραφή επίσκεψης που περιέχει εκτελεσμένα παραπεμπτικά
    const referrals = await dbService.listReferrals(req.params.id);
    const executed = referrals.filter(
      r => r.status === 'partially_executed' || r.status === 'fully_executed'
    );
    if (executed.length > 0) {
      res.status(409).json({
        error:
          `Η επίσκεψη περιέχει ${executed.length} εκτελεσμένο(α) παραπεμπτικό(ά) και δεν μπορεί ` +
          'να διαγραφεί. Ακυρώστε πρώτα την εκτέλεση από τον φορέα.',
        code: 'REFERRAL_EXECUTED',
        blockedReferrals: executed.map(r => ({ id: r.id, barcode: (r as any).barcode, status: r.status })),
      });
      return;
    }

    await dbService.deleteVisit(req.params.id);
    res.json({ message: 'Η επίσκεψη διαγράφηκε επιτυχώς' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== APPOINTMENTS (Ημερολόγιο) ==========

const APPOINTMENT_STATUSES = Object.values(AppointmentStatus) as string[];

/** Λίστα ραντεβού (φίλτρα: patientId, from, to, status) */
app.get('/api/appointments', authMiddleware(true), async (req: Request, res: Response) => {
  try {
    const appointments = await dbService.listAppointments({
      patientId: (req.query.patientId as string) || undefined,
      from: (req.query.from as string) || undefined,
      to: (req.query.to as string) || undefined,
      status: (req.query.status as string) || undefined,
    });
    res.json({ appointments, total: appointments.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Λήψη ενός ραντεβού */
app.get('/api/appointments/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const appointment = await dbService.getAppointment(req.params.id);
    if (!appointment) {
      res.status(404).json({ error: 'Το ραντεβού δεν βρέθηκε' });
      return;
    }
    res.json({ appointment });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Δημιουργία νέου ραντεβού (προαιρετικά δημιουργεί και Hapio booking) */
app.post('/api/appointments', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { patientId, patientName, scheduledAt, reason, notes, durationMinutes, status } = req.body;

    if (!patientId || !scheduledAt || !reason) {
      res.status(400).json({ error: 'Απαιτούνται patientId, scheduledAt και reason' });
      return;
    }
    if (Number.isNaN(new Date(scheduledAt).getTime())) {
      res.status(400).json({ error: 'Μη έγκυρη ημερομηνία/ώρα ραντεβού' });
      return;
    }
    if (status && !APPOINTMENT_STATUSES.includes(status)) {
      res.status(400).json({ error: `Μη έγκυρη κατάσταση ραντεβού: ${status}` });
      return;
    }

    const now = new Date().toISOString();
    const appointment: Appointment = {
      id: req.body.id || `appointment_${Date.now()}`,
      patientId,
      patientName: patientName || '',
      doctorId: req.user?.uid,
      scheduledAt: new Date(scheduledAt).toISOString(),
      durationMinutes: Number(durationMinutes) > 0 ? Number(durationMinutes) : undefined,
      reason,
      notes: notes || '',
      status: status || AppointmentStatus.SCHEDULED,
      createdAt: now,
      updatedAt: now,
    };

    let saved = await dbService.saveAppointment(appointment);
    let hapioWarning: string | undefined;

    // Αυτόματη δημιουργία booking στο Hapio (αν έχει ρυθμιστεί)
    const wantsHapio =
      req.body?.hapio !== false &&
      appointment.status !== AppointmentStatus.CANCELLED &&
      appointment.status !== AppointmentStatus.NO_SHOW;
    if (wantsHapio && hapioAutoPushEnabled() && (await isHapioConfigured())) {
      try {
        const booking = await createBookingForAppointment(saved, {
          serviceId: req.body?.hapioServiceId,
          locationId: req.body?.hapioLocationId,
          resourceId: req.body?.hapioResourceId,
        });
        saved = await dbService.updateAppointment(saved.id, {
          hapioBookingId: booking.id,
          hapio: {
            bookingId: booking.id,
            serviceId: booking.service?.id,
            locationId: booking.location?.id,
            resourceId: booking.resource?.id,
            syncedAt: new Date().toISOString(),
          },
        });
      } catch (err: any) {
        hapioWarning = err?.message || 'Αποτυχία δημιουργίας booking στο Hapio';
        saved = await dbService.updateAppointment(saved.id, {
          hapio: { bookingId: '', lastError: hapioWarning },
        });
      }
    }

    res.status(201).json({ appointment: saved, ...(hapioWarning ? { hapioWarning } : {}) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ενημέρωση ραντεβού (συγχρονίζει και το Hapio booking) */
app.put('/api/appointments/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { status, scheduledAt } = req.body;
    if (status && !APPOINTMENT_STATUSES.includes(status)) {
      res.status(400).json({ error: `Μη έγκυρη κατάσταση ραντεβού: ${status}` });
      return;
    }
    if (scheduledAt && Number.isNaN(new Date(scheduledAt).getTime())) {
      res.status(400).json({ error: 'Μη έγκυρη ημερομηνία/ώρα ραντεβού' });
      return;
    }

    const updates: Partial<Appointment> = { ...req.body };
    delete updates.id;
    delete updates.createdAt;
    delete updates.hapioBookingId;
    delete updates.hapio;
    if (scheduledAt) updates.scheduledAt = new Date(scheduledAt).toISOString();
    if (updates.durationMinutes !== undefined) {
      updates.durationMinutes = Number(updates.durationMinutes) > 0
        ? Number(updates.durationMinutes)
        : undefined;
    }

    const current = await dbService.getAppointment(req.params.id);
    if (!current) {
      res.status(404).json({ error: 'Το ραντεβού δεν βρέθηκε' });
      return;
    }

    let appointment = await dbService.updateAppointment(req.params.id, updates);
    const warnings: string[] = [];

    if (appointment.hapioBookingId && (await isHapioConfigured())) {
      const cancelledStatus =
        appointment.status === AppointmentStatus.CANCELLED ||
        appointment.status === AppointmentStatus.NO_SHOW;

      try {
        if (cancelledStatus) {
          await cancelBookingIfExists(appointment.hapioBookingId);
          appointment = await dbService.updateAppointment(appointment.id, {
            hapio: { ...(appointment.hapio || { bookingId: appointment.hapioBookingId }), syncedAt: new Date().toISOString() },
          });
        } else {
          // Κάθε μεταβολή (ώρα, διάρκεια, λόγος, σημειώσεις, ασθενής) ανεβαίνει απευθείας
          const booking = await updateBookingForAppointment(appointment.hapioBookingId, appointment);
          appointment = await dbService.updateAppointment(appointment.id, {
            hapio: {
              bookingId: booking.id,
              serviceId: booking.service?.id,
              locationId: booking.location?.id,
              resourceId: booking.resource?.id,
              syncedAt: new Date().toISOString(),
            },
          });
        }
      } catch (err: any) {
        warnings.push(err?.message || 'Αποτυχία συγχρονισμού με Hapio');
        appointment = await dbService.updateAppointment(appointment.id, {
          hapio: {
            ...(appointment.hapio || {
              bookingId: appointment.hapioBookingId || '',
            }),
            lastError: warnings[warnings.length - 1],
          },
        });
      }
    }

    res.json({ appointment, ...(warnings.length > 0 ? { hapioWarning: warnings.join(' · ') } : {}) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Διαγραφή ραντεβού (ακυρώνει και το Hapio booking) */
app.delete('/api/appointments/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const appointment = await dbService.getAppointment(req.params.id);
    let hapioWarning: string | undefined;

    if (appointment?.hapioBookingId && (await isHapioConfigured())) {
      const canceled = await cancelBookingIfExists(appointment.hapioBookingId);
      if (canceled.error) hapioWarning = canceled.error;
    }

    await dbService.deleteAppointment(req.params.id);
    res.json({
      message: 'Το ραντεβού διαγράφηκε επιτυχώς',
      ...(hapioWarning ? { hapioWarning } : {}),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Μετατροπή ραντεβού σε επίσκεψη.
 * Δημιουργεί επίσκεψη με τα στοιχεία του ραντεβού και συνδέει το ραντεβού
 * με αυτήν (status = completed, visitId).
 */
app.post(
  '/api/appointments/:id/convert-to-visit',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const appointment = await dbService.getAppointment(req.params.id);
      if (!appointment) {
        res.status(404).json({ error: 'Το ραντεβού δεν βρέθηκε' });
        return;
      }

      if (appointment.visitId) {
        const existing = await dbService.getVisit(appointment.visitId);
        res.status(409).json({
          error: 'Το ραντεβού έχει ήδη μετατραπεί σε επίσκεψη',
          code: 'ALREADY_CONVERTED',
          visit: existing,
        });
        return;
      }

      const scheduled = new Date(appointment.scheduledAt);
      const fallbackDate = `${scheduled.getFullYear()}-${String(scheduled.getMonth() + 1).padStart(2, '0')}-${String(scheduled.getDate()).padStart(2, '0')}`;
      const visitDate =
        typeof req.body?.visitDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.visitDate)
          ? req.body.visitDate
          : fallbackDate;

      const now = new Date().toISOString();
      const visit: Visit = {
        id: `visit_${Date.now()}`,
        patientId: appointment.patientId,
        patientName: appointment.patientName || '',
        visitDate,
        reason: appointment.reason || 'Ραντεβού',
        diagnosis: '',
        notes: appointment.notes || '',
        doctorId: req.user?.uid,
        status: 'scheduled' as Visit['status'],
        createdAt: now,
        updatedAt: now,
      };

      const savedVisit = await dbService.saveVisit(visit);
      const updated = await dbService.updateAppointment(appointment.id, {
        status: AppointmentStatus.COMPLETED,
        visitId: savedVisit.id,
      });

      res.status(201).json({ appointment: updated, visit: savedVisit });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

// ========== HAPIO (ραντεβού / bookings) ==========

/** Κατάσταση σύνδεσης με Hapio */
app.get('/api/hapio/status', authMiddleware(), async (_req: Request, res: Response) => {
  const config = await getHapioConfig();
  const base = {
    configured: Boolean(config.apiKey),
    baseUrl: config.baseUrl,
    defaults: {
      locationId: config.locationId || null,
      serviceId: config.serviceId || null,
      resourceId: config.resourceId || null,
    },
    autoPush: hapioAutoPushEnabled(),
  };

  if (!config.apiKey) {
    res.json({ ...base, connected: false });
    return;
  }

  try {
    const [project, locations, services, resources] = await Promise.all([
      getProject(),
      listLocations(),
      listServices(),
      listResources(),
    ]);

    const serviceId = config.serviceId || services[0]?.id;
    const service = services.find(item => item.id === serviceId);
    const resourceId = config.resourceId || resources[0]?.id;
    const resource = resources.find(item => item.id === resourceId);

    res.json({
      ...base,
      connected: true,
      project: { id: project.id, name: project.name, enabled: project.enabled },
      counts: {
        locations: locations.length,
        services: services.length,
        resources: resources.length,
      },
      booking: {
        serviceId: service?.id ?? null,
        serviceName: service?.name ?? null,
        durationMinutes: parseHapioDuration(service?.duration),
        bookableIntervalMinutes: parseHapioDuration(service?.bookable_interval),
        resourceId: resource?.id ?? null,
        resourceName: resource?.name ?? null,
      },
      options: {
        services: services.map(item => ({
          id: item.id,
          name: item.name,
          durationMinutes: parseHapioDuration(item.duration),
          bookableIntervalMinutes: parseHapioDuration(item.bookable_interval),
        })),
        resources: resources.map(item => ({ id: item.id, name: item.name })),
      },
    });
  } catch (error) {
    res.json({
      ...base,
      connected: false,
      error: (error as any)?.message || 'Σφάλμα σύνδεσης με Hapio',
      code: error instanceof HapioError ? error.code : undefined,
    });
  }
});

/** Δημιουργία προεπιλογών (location / service / resource / ωράριο) — admin */
app.post(
  '/api/hapio/setup',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const result = await setupHapioProject({
        locationName: req.body?.locationName,
        serviceName: req.body?.serviceName,
        resourceName: req.body?.resourceName,
        timeZone: req.body?.timeZone,
        serviceDurationMinutes: Number(req.body?.serviceDurationMinutes) || undefined,
      });
      res.status(201).json({ message: 'Οι προεπιλογές Hapio είναι έτοιμες', ...result });
    } catch (error) {
      sendHapioError(res, error);
    }
  }
);

app.get('/api/hapio/locations', authMiddleware(), async (_req: Request, res: Response) => {
  try {
    res.json({ locations: await listLocations() });
  } catch (error) {
    sendHapioError(res, error);
  }
});

app.get('/api/hapio/services', authMiddleware(), async (_req: Request, res: Response) => {
  try {
    res.json({ services: await listServices() });
  } catch (error) {
    sendHapioError(res, error);
  }
});

app.get('/api/hapio/resources', authMiddleware(), async (_req: Request, res: Response) => {
  try {
    res.json({ resources: await listResources() });
  } catch (error) {
    sendHapioError(res, error);
  }
});

/** Ρυθμίσεις ραντεβού: διάρκεια + βήμα διαθεσιμότητας (admin) */
app.patch(
  '/api/hapio/service',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const durationMinutes = Number(req.body?.durationMinutes) || undefined;
      const bookableIntervalMinutes = Number(req.body?.bookableIntervalMinutes) || undefined;

      const validDurations = [10, 15, 20, 30, 45, 60, 90, 120];
      const validIntervals = [5, 10, 15, 20, 30, 60];

      if (durationMinutes && !validDurations.includes(durationMinutes)) {
        res.status(400).json({
          error: `Μη έγκυρη διάρκεια. Επιτρεπτές τιμές: ${validDurations.join(', ')} λεπτά`,
          code: 'INVALID_DURATION',
        });
        return;
      }
      if (bookableIntervalMinutes && !validIntervals.includes(bookableIntervalMinutes)) {
        res.status(400).json({
          error: `Μη έγκυρο βήμα ώρας. Επιτρεπτές τιμές: ${validIntervals.join(', ')} λεπτά`,
          code: 'INVALID_INTERVAL',
        });
        return;
      }

      const service = await updateServiceSettings({ durationMinutes, bookableIntervalMinutes });
      res.json({
        message: 'Οι ρυθμίσεις ραντεβού ενημερώθηκαν',
        service,
        durationMinutes: parseHapioDuration(service.duration),
        bookableIntervalMinutes: parseHapioDuration(service.bookable_interval),
      });
    } catch (error) {
      sendHapioError(res, error);
    }
  }
);

/** Επιλογή προσωπικού (resource) για τα online ραντεβού (admin) */
app.put(
  '/api/hapio/resource',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const resourceId = String(req.body?.resourceId || '').trim();
      if (!resourceId) {
        res.status(400).json({ error: 'Απαιτείται resourceId', code: 'MISSING_RESOURCE' });
        return;
      }
      const resource = await selectResource(resourceId);
      res.json({ message: `Το προσωπικό ορίστηκε σε «${resource.name}»`, resource });
    } catch (error) {
      sendHapioError(res, error);
    }
  }
);

/** Δημιουργία νέου προσωπικού (resource) (admin) */
app.post(
  '/api/hapio/resources',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const name = String(req.body?.name || '').trim();
      if (!name) {
        res.status(400).json({ error: 'Απαιτείται όνομα', code: 'MISSING_NAME' });
        return;
      }
      const resource = await createResource({
        name,
        maxSimultaneousBookings: Number(req.body?.maxSimultaneousBookings) || 1,
      });
      res.status(201).json({ message: `Το προσωπικό «${resource.name}» δημιουργήθηκε`, resource });
    } catch (error) {
      sendHapioError(res, error);
    }
  }
);

/** Bookings απευθείας από το Hapio (για προβολή/έλεγχο) */
app.get('/api/hapio/bookings', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const from = (req.query.from as string) || undefined;
    const to = (req.query.to as string) || undefined;
    const canceled = String(req.query.canceled || 'exclude');
    const bookings = await listBookings({
      from,
      to,
      locationId: (req.query.locationId as string) || undefined,
      serviceId: (req.query.serviceId as string) || undefined,
      resourceId: (req.query.resourceId as string) || undefined,
      canceled:
        canceled === 'include' || canceled === 'only' ? canceled : 'exclude',
      temporary: 'exclude',
    });
    const summaries = bookings.map(toBookingSummary);
    res.json({ bookings: summaries, total: summaries.length });
  } catch (error) {
    sendHapioError(res, error);
  }
});

/** Διαθέσιμα slots υπηρεσίας (availability) */
app.get('/api/hapio/availability', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const config = await getHapioConfig();
    const serviceId = (req.query.serviceId as string) || config.serviceId || '';
    const locationId = (req.query.locationId as string) || config.locationId || '';
    const from = (req.query.from as string) || new Date().toISOString();
    const to =
      (req.query.to as string) ||
      new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    if (!serviceId) {
      res.status(400).json({
        error: 'Απαιτείται serviceId (ή ρυθμισμένο HAPIO_SERVICE_ID)',
        code: 'MISSING_SERVICE',
      });
      return;
    }
    if (!locationId) {
      res.status(400).json({
        error: 'Απαιτείται locationId (ή ρυθμισμένο HAPIO_LOCATION_ID)',
        code: 'MISSING_LOCATION',
      });
      return;
    }

    const slots = await getBookableSlots(serviceId, {
      from,
      to,
      locationId,
      resourceId: (req.query.resourceId as string) || config.resourceId,
    });
    res.json({ serviceId, locationId, from, to, slots, total: slots.length });
  } catch (error) {
    sendHapioError(res, error);
  }
});

/** Εισαγωγή bookings από Hapio στα τοπικά ραντεβού (ημέρα, μήνας ή from/to) */
app.post('/api/hapio/sync', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const month = String(req.body?.month || '').trim();
    const monthMatch = /^(\d{4})-(\d{2})$/.exec(month);
    const date = String(req.body?.date || '').trim();
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);

    let from = String(req.body?.from || '').trim();
    let to = String(req.body?.to || '').trim();

    if (monthMatch) {
      const year = Number(monthMatch[1]);
      const monthIndex = Number(monthMatch[2]) - 1;
      from = new Date(year, monthIndex, 1, 0, 0, 0, 0).toISOString();
      to = new Date(year, monthIndex + 1, 0, 23, 59, 59, 999).toISOString();
    } else if (dateMatch) {
      from = new Date(
        Number(dateMatch[1]),
        Number(dateMatch[2]) - 1,
        Number(dateMatch[3]),
        0,
        0,
        0,
        0
      ).toISOString();
      to = new Date(
        Number(dateMatch[1]),
        Number(dateMatch[2]) - 1,
        Number(dateMatch[3]),
        23,
        59,
        59,
        999
      ).toISOString();
    }

    if (!from || !to) {
      res.status(400).json({
        error: 'Απαιτείται month (YYYY-MM), date (YYYY-MM-DD) ή from/to',
        code: 'MISSING_RANGE',
      });
      return;
    }
    if (Number.isNaN(new Date(from).getTime()) || Number.isNaN(new Date(to).getTime())) {
      res.status(400).json({ error: 'Μη έγκυρο εύρος ημερομηνιών', code: 'INVALID_RANGE' });
      return;
    }

    const result = await syncBookingsToAppointments({ from, to, doctorId: req.user?.uid });
    res.json({ message: 'Ο συγχρονισμός ολοκληρώθηκε', from, to, ...result });
  } catch (error) {
    sendHapioError(res, error);
  }
});

/**
 * Χειροκίνητος συγχρονισμός ραντεβού με το Hapio.
 * - Αν δεν υπάρχει booking → δημιουργία (201)
 * - Αν υπάρχει → επανάληψη ενημέρωσης (200), π.χ. μετά από «fully booked»
 */
app.post('/api/appointments/:id/hapio', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const appointment = await dbService.getAppointment(req.params.id);
    if (!appointment) {
      res.status(404).json({ error: 'Το ραντεβού δεν βρέθηκε' });
      return;
    }

    // Ήδη συνδεδεμένο → επανασυγχρονισμός των στοιχείων του ραντεβού
    if (appointment.hapioBookingId) {
      try {
        const booking = await updateBookingForAppointment(appointment.hapioBookingId, appointment);
        const updated = await dbService.updateAppointment(appointment.id, {
          hapio: {
            bookingId: booking.id,
            serviceId: booking.service?.id,
            locationId: booking.location?.id,
            resourceId: booking.resource?.id,
            syncedAt: new Date().toISOString(),
          },
        });
        res.json({ appointment: updated, booking: toBookingSummary(booking), resynced: true });
      } catch (err) {
        const message = (err as any)?.message || 'Αποτυχία επανασυγχρονισμού με Hapio';
        const failed = await dbService.updateAppointment(appointment.id, {
          hapio: {
            ...(appointment.hapio || { bookingId: appointment.hapioBookingId }),
            lastError: message,
          },
        });
        if (err instanceof HapioError && err.code !== 'NOT_CONFIGURED') {
          res.status(502).json({
            error: message,
            code: 'HAPIO_RESYNC_FAILED',
            appointment: failed,
          });
          return;
        }
        sendHapioError(res, err);
      }
      return;
    }

    const booking = await createBookingForAppointment(appointment, {
      serviceId: req.body?.serviceId,
      locationId: req.body?.locationId,
      resourceId: req.body?.resourceId,
    });

    const updated = await dbService.updateAppointment(appointment.id, {
      hapioBookingId: booking.id,
      hapio: {
        bookingId: booking.id,
        serviceId: booking.service?.id,
        locationId: booking.location?.id,
        resourceId: booking.resource?.id,
        syncedAt: new Date().toISOString(),
      },
    });

    res.status(201).json({ appointment: updated, booking: toBookingSummary(booking) });
  } catch (error) {
    sendHapioError(res, error);
  }
});

/** Ακύρωση του Hapio booking ενός ραντεβού */
app.post(
  '/api/appointments/:id/hapio/cancel',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const appointment = await dbService.getAppointment(req.params.id);
      if (!appointment) {
        res.status(404).json({ error: 'Το ραντεβού δεν βρέθηκε' });
        return;
      }
      if (!appointment.hapioBookingId) {
        res.status(409).json({
          error: 'Το ραντεβού δεν είναι συνδεδεμένο με booking στο Hapio',
          code: 'NOT_LINKED',
        });
        return;
      }

      const canceled = await cancelBookingIfExists(appointment.hapioBookingId);
      if (canceled.error) {
        res.status(502).json({ error: canceled.error, code: 'HAPIO_CANCEL_FAILED' });
        return;
      }

      const updated = await dbService.updateAppointment(appointment.id, {
        hapio: {
          bookingId: appointment.hapioBookingId,
          serviceId: appointment.hapio?.serviceId,
          locationId: appointment.hapio?.locationId,
          resourceId: appointment.hapio?.resourceId,
          syncedAt: new Date().toISOString(),
        },
      });

      res.json({ appointment: updated, canceled: canceled.canceled });
    } catch (error) {
      sendHapioError(res, error);
    }
  }
);

// ========== REFERRALS (protected) ==========

/** Λίστα παραπεμπτικών (φιλτράρισμα ανά επίσκεψη ή ασθενή) */
app.get('/api/referrals', authMiddleware(true), async (req: Request, res: Response) => {
  try {
    const visitId = req.query.visitId as string | undefined;
    const patientId = req.query.patientId as string | undefined;
    const referrals = await dbService.listReferrals(visitId, patientId, req.user?.uid);
    res.json({ referrals, total: referrals.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Λήψη ενός παραπεμπτικού */
app.get('/api/referrals/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const referral = await dbService.getReferral(req.params.id);
    if (!referral) {
      res.status(404).json({ error: 'Το παραπεμπτικό δεν βρέθηκε' });
      return;
    }
    res.json({ referral });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Δημιουργία νέου παραπεμπτικού (απαιτεί visitId) */
app.post('/api/referrals', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { visitId, patientId, specialty, reason, hospital, referralDate, notes, status, patientName, visitReason } = req.body;

    if (!visitId || !patientId || !specialty || !reason || !referralDate) {
      res.status(400).json({ error: 'Απαιτούνται visitId, patientId, specialty, reason και referralDate' });
      return;
    }

    // Επαλήθευση ότι η επίσκεψη υπάρχει
    const visit = await dbService.getVisit(visitId);
    if (!visit) {
      res.status(400).json({ error: 'Η επίσκεψη δεν βρέθηκε. Πρέπει πρώτα να καταχωρηθεί επίσκεψη.' });
      return;
    }

    const now = new Date().toISOString();
    const referral: Referral = {
      id: req.body.id || `referral_${Date.now()}`,
      visitId,
      patientId,
      patientName: patientName || visit.patientName || '',
      visitReason: visitReason || visit.reason || '',
      specialty,
      reason,
      hospital: hospital || '',
      referralDate,
      status: status || 'pending',
      notes: notes || '',
      reportUrl: '',
      doctorId: req.user?.uid,
      createdAt: now,
      updatedAt: now,
    };

    const saved = await dbService.saveReferral(referral);
    res.status(201).json({ referral: saved });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ενημέρωση παραπεμπτικού */
app.put('/api/referrals/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const before = await dbService.getReferral(req.params.id);
    if (!before) {
      res.status(404).json({ error: 'Το παραπεμπτικό δεν βρέθηκε' });
      return;
    }

    const referral = await dbService.updateReferral(req.params.id, req.body);

    // Μετάβαση σε «Ολοκληρώθηκε» → αυτόματη αποστολή αποτελεσμάτων στον φορέα
    let resultsSubmission: Awaited<ReturnType<typeof maybeAutoSubmitResults>> | undefined;
    if (before.status !== 'completed' && referral.status === 'completed') {
      const userId = req.user!.authUserId || req.user!.uid;
      resultsSubmission = await maybeAutoSubmitResults(userId, referral.id);
    }

    res.json({ referral, resultsSubmission });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// REFERRAL ATTACHMENTS — επισυναπτόμενα PDF παραπεμπτικού
// ============================================================

/**
 * Multer αποκωδικοποιεί τα ονόματα αρχείων ως latin1 σε ορισμένους clients.
 * Επιχειρούμε επανα-αποκωδικοποίηση σε UTF-8 μόνο όταν αυτό βγάζει έγκυρο
 * αποτέλεσμα (π.χ. ελληνικά ονόματα αρχείων).
 */
function decodeUploadFileName(name: string): string {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const base = raw.split(/[\\/]/).pop() || raw;
  if (!/[^\x00-\x7F]/.test(base)) return base;
  try {
    const decoded = Buffer.from(base, 'latin1').toString('utf8');
    if (decoded && !decoded.includes('\ufffd')) return decoded;
  } catch {
    /* ignore */
  }
  return base;
}

/** Λίστα επισυναπτόμενων παραπεμπτικού */
app.get('/api/referrals/:id/attachments', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const referral = await dbService.getReferral(req.params.id);
    if (!referral) {
      res.status(404).json({ error: 'Το παραπεμπτικό δεν βρέθηκε' });
      return;
    }
    const attachments = await dbService.listReferralAttachments(req.params.id);
    res.json({ attachments });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** Ανέβασμα PDF επισυναπτόμενου σε παραπεμπτικό */
app.post(
  '/api/referrals/:id/attachments',
  authMiddleware(),
  (req: Request, res: Response, next: NextFunction) => {
    uploadPdf.single('file')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({
            error: 'Το αρχείο υπερβαίνει το μέγιστο μέγεθος (20MB)',
            code: 'FILE_TOO_LARGE',
          });
          return;
        }
        res.status(400).json({
          error: err.message || 'Σφάλμα ανεβάσματος αρχείου',
          code: 'UPLOAD_ERROR',
        });
        return;
      }
      next();
    });
  },
  async (req: Request, res: Response) => {
    try {
      const referral = await dbService.getReferral(req.params.id);
      if (!referral) {
        res.status(404).json({ error: 'Το παραπεμπτικό δεν βρέθηκε' });
        return;
      }

      const file = req.file;
      if (!file || !file.buffer || file.size === 0) {
        res.status(400).json({ error: 'Δεν βρέθηκε αρχείο', code: 'NO_FILE' });
        return;
      }

      const fileName = decodeUploadFileName(file.originalname) || 'attachment.pdf';
      const isPdfName = /\.pdf$/i.test(fileName);
      const isPdfMime = ['application/pdf', 'application/x-pdf'].includes(
        String(file.mimetype || '').toLowerCase()
      );
      const hasPdfMagic = file.buffer.length >= 5 && file.buffer.subarray(0, 5).toString('latin1') === '%PDF-';
      if (!hasPdfMagic || (!isPdfName && !isPdfMime)) {
        res.status(400).json({
          error: 'Επιτρέπονται μόνο αρχεία PDF',
          code: 'NOT_PDF',
        });
        return;
      }

      const attachment = await dbService.saveReferralAttachment({
        id: `ratt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        referralId: referral.id,
        fileName: fileName.slice(0, 200),
        mimeType: 'application/pdf',
        sizeBytes: file.size,
        content: file.buffer,
        doctorId: req.user?.uid,
      });

      res.status(201).json({
        message: `Το αρχείο «${attachment.fileName}» ανέβηκε επιτυχώς`,
        attachment,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Λήψη/προβολή περιεχομένου επισυναπτόμενου (inline PDF) */
app.get(
  '/api/referrals/:id/attachments/:attachmentId',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const attachment = await dbService.getReferralAttachment(req.params.attachmentId);
      if (!attachment || attachment.referralId !== req.params.id) {
        res.status(404).json({ error: 'Το επισυναπτόμενο δεν βρέθηκε' });
        return;
      }

      const safeAsciiName = attachment.fileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
      res.setHeader('Content-Type', attachment.mimeType || 'application/pdf');
      res.setHeader('Content-Length', String(attachment.content.length));
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${safeAsciiName}"; filename*=UTF-8''${encodeURIComponent(attachment.fileName)}`
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.end(attachment.content);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Διαγραφή επισυναπτόμενου */
app.delete(
  '/api/referrals/:id/attachments/:attachmentId',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const deleted = await dbService.deleteReferralAttachment(
        req.params.id,
        req.params.attachmentId
      );
      if (!deleted) {
        res.status(404).json({ error: 'Το επισυναπτόμενο δεν βρέθηκε' });
        return;
      }
      res.json({ message: 'Το επισυναπτόμενο διαγράφηκε επιτυχώς' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

// ============================================================
// LAB RESULTS — «Καταχώρηση Εργαστηριακών Αποτελεσμάτων» (ΗΔΙΚΑ)
// ============================================================

/**
 * POST /api/efulfillment/referrals/:id/submit-results
 * Αποστολή αποτελεσμάτων παραπεμπτικού στον φορέα.
 * Body: { force?: boolean } — επαν-αποστολή αν έχει ήδη σταλεί.
 */
app.post(
  '/api/efulfillment/referrals/:id/submit-results',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const outcome = await submitReferralResults(userId, req.params.id, {
        force: Boolean(req.body?.force),
      });

      res.json({
        message: `Τα αποτελέσματα στάλθηκαν στον φορέα (${outcome.indicatorCount} δείκτες, ${outcome.examCount} εξετάσεις)`,
        referral: outcome.referral,
        sentAt: outcome.sentAt,
        examCount: outcome.examCount,
        indicatorCount: outcome.indicatorCount,
        response: outcome.response,
      });
    } catch (error: any) {
      const code = error?.code as string | undefined;
      const status =
        code === 'NOT_FOUND'
          ? 404
          : code === 'ALREADY_SUBMITTED'
          ? 409
          : code === 'NOTHING_NEW'
          ? 409
          : code === 'REPO_LOCKED'
          ? 429
          : code === 'INVALID_API_KEY'
          ? 502
          : code === 'NO_RESULTS' ||
            code === 'NO_BARCODE' ||
            code === 'NO_PATIENT_AMKA' ||
            code === 'NO_DOCTOR_AMKA' ||
            code === 'NO_LAB_PROFILE' ||
            code === 'NO_LAB_VAT' ||
            code === 'NO_LAB_LICENSE' ||
            code === 'NO_LAB_NAME' ||
            code === 'NO_PATIENT'
          ? 422
          : code === 'AUTH' || code === '601' || code === '603'
          ? 401
          : code === 'PROVIDER_OPERATION'
          ? 502
          : 502;

      res.status(status).json({
        error: error?.message || 'Σφάλμα αποστολής αποτελεσμάτων',
        code: code || 'SUBMIT_FAILED',
      });
    }
  }
);

/** GET /api/lab-profile — στοιχεία εργαστηρίου (επωνυμία/ΑΦΜ από φορέα + κωδικός ΕΟΠΥΥ) */
app.get('/api/lab-profile', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const userId = req.user!.authUserId || req.user!.uid;
    const [saved, identity, lock] = await Promise.all([
      getLabProfile(userId),
      resolveLabIdentity(userId),
      getActiveRepoLock(),
    ]);
    res.json({
      profile: saved,
      identity,
      /** Διαγνωστικά: ποιο username/api-key χρησιμοποιεί το Lab Data Repository */
      credentials: await describeLabRepoCredentials(userId),
      /** Ενεργό κλείδωμα λογαριασμού φορέα (30λεπτο cooldown) */
      lock: lock
        ? { ...lock, remainingMs: lockRemainingMs(lock) }
        : null,
      /** Ποια πεδία προέρχονται από τα Στοιχεία Φορέα */
      source: {
        labName: identity?.labName ? 'efulfillment' : null,
        vatNumber: identity?.vatNumber ? 'efulfillment' : null,
        licenseNumber: saved?.licenseNumber ? 'manual' : null,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** DELETE /api/lab-profile/lock — χειροκίνητη άρση του cooldown (admin) */
app.delete(
  '/api/lab-profile/lock',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    try {
      await clearRepoLock();
      res.json({ message: 'Το κλείδωμα λογαριασμού φορέα αφαιρέθηκε' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Καθαρισμός/έλεγχος των πεδίων στοιχείων εργαστηρίου από το body */
function parseLabProfileInput(body: any): { ok: true; profile: LabProfile } | { ok: false; error: string } {
  const { labName, vatNumber, licenseNumber, doctorSpecialty } = body || {};
  const cleanVat = String(vatNumber ?? '').replace(/\D/g, '');

  if (cleanVat && cleanVat.length !== 9) {
    return { ok: false, error: 'Το ΑΦΜ πρέπει να έχει 9 ψηφία' };
  }

  if (!String(labName ?? '').trim() && !cleanVat && !String(licenseNumber ?? '').trim()) {
    return {
      ok: false,
      error: 'Συμπληρώστε τουλάχιστον επωνυμία, ΑΦΜ ή κωδικό εγκατάστασης ΕΟΠΥΥ',
    };
  }

  return {
    ok: true,
    profile: {
      ...(String(labName ?? '').trim() ? { labName: String(labName).trim() } : {}),
      ...(cleanVat ? { vatNumber: cleanVat } : {}),
      ...(String(licenseNumber ?? '').trim()
        ? { licenseNumber: String(licenseNumber).trim() }
        : {}),
      ...(doctorSpecialty ? { doctorSpecialty: String(doctorSpecialty).trim() } : {}),
    },
  };
}

/** PUT /api/lab-profile — αποθήκευση στοιχείων εργαστηρίου του ίδιου του χρήστη (admin only) */
app.put('/api/lab-profile', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const parsed = parseLabProfileInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error, code: 'VALIDATION_ERROR' });
      return;
    }

    const userId = req.user!.authUserId || req.user!.uid;
    await saveLabProfile(parsed.profile, userId);

    res.json({
      message: 'Τα στοιχεία εργαστηρίου αποθηκεύτηκαν',
      profile: parsed.profile,
      identity: await resolveLabIdentity(userId),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ── Admin: στοιχεία εργαστηρίου ανά χρήστη ──
// Είναι διαφορετικά για κάθε χρήστη (διαφορετικός φορέας/μονάδα), γι' αυτό
// ρυθμίζονται ξεχωριστά από την κονσόλα (Χρήστες → Εργαστήριο).

app.get(
  '/api/admin/users/:uid/lab-profile',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const userId = profile.id || profile.uid;
      const [saved, identity, lock] = await Promise.all([
        getLabProfile(userId),
        resolveLabIdentity(userId),
        getActiveRepoLock(),
      ]);

      res.json({
        user: {
          uid: profile.uid,
          id: profile.id,
          email: profile.email,
          displayName: profile.displayName,
          role: profile.role,
        },
        profile: saved,
        identity,
        credentials: await describeLabRepoCredentials(userId),
        lock: lock ? { ...lock, remainingMs: lockRemainingMs(lock) } : null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

app.put(
  '/api/admin/users/:uid/lab-profile',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const parsed = parseLabProfileInput(req.body);
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error, code: 'VALIDATION_ERROR' });
        return;
      }

      const userId = profile.id || profile.uid;
      await saveLabProfile(parsed.profile, userId);

      console.log(
        `🧪 [Admin] ${req.user!.email} ενημέρωσε τα στοιχεία εργαστηρίου του χρήστη ${profile.email}`
      );

      res.json({
        message: 'Τα στοιχεία εργαστηρίου αποθηκεύτηκαν',
        profile: parsed.profile,
        identity: await resolveLabIdentity(userId),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** DELETE /api/admin/users/:uid/lab-profile — καθαρισμός των στοιχείων του χρήστη */
app.delete(
  '/api/admin/users/:uid/lab-profile',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const userId = profile.id || profile.uid;
      // Αποθηκεύουμε κενό record ώστε να μη χρησιμοποιείται καμία παράκαμψη.
      await dbService.setSetting(labProfileKey(userId), '{}');

      res.json({
        message: 'Τα στοιχεία εργαστηρίου καθαρίστηκαν — χρησιμοποιούνται μόνο του φορέα',
        profile: null,
        identity: await resolveLabIdentity(userId),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** GET /api/admin/lab-repo/config — ενεργό Api-Key Lab Data Repository (μασκαρισμένο) */
app.get(
  '/api/admin/lab-repo/config',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    res.json({
      apiKeyMasked: maskedLabRepoApiKey(),
      apiKeySource: labRepoApiKeySource(),
    });
  }
);

/** PUT /api/admin/lab-repo/config — ορισμός Api-Key Lab Data Repository */
app.put(
  '/api/admin/lab-repo/config',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const apiKey = String(req.body?.apiKey || '').trim();
      if (apiKey.length < 8) {
        res.status(400).json({ error: 'Μη έγκυρο Api-Key', code: 'VALIDATION_ERROR' });
        return;
      }
      await saveLabRepoApiKey(apiKey);
      res.json({
        message: 'Το Api-Key του Lab Data Repository αποθηκεύτηκε',
        apiKeyMasked: maskedLabRepoApiKey(),
        apiKeySource: labRepoApiKeySource(),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** GET /api/efulfillment/referrals/:id/fetch-results — άντληση αποτελεσμάτων από φορέα */
app.get(
  '/api/efulfillment/referrals/:id/fetch-results',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const outcome = await syncReferralResultsFromProvider(userId, req.params.id);
      const exams = await dbService.listExams(req.params.id);
      res.json({ ...outcome, exams });
    } catch (error: any) {
      const code = error?.code as string | undefined;
      const status =
        code === 'NOT_FOUND'
          ? 404
          : code === 'REPO_LOCKED'
          ? 429
          : code === 'NO_BARCODE' || code === 'NO_CREDENTIALS'
          ? 422
          : code === 'INVALID_API_KEY'
          ? 502
          : 502;
      res.status(status).json({
        error: error?.message || 'Σφάλμα άντλησης αποτελεσμάτων',
        code: code || 'FETCH_FAILED',
      });
    }
  }
);

/** DELETE /api/efulfillment/referrals/:id/fetch-results — ακύρωση αντληθέντων αποτελεσμάτων */
app.delete(
  '/api/efulfillment/referrals/:id/fetch-results',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.authUserId || req.user!.uid;
      const outcome = await cancelReferralResultsFromProvider(userId, req.params.id);
      const [referral, exams] = await Promise.all([
        dbService.getReferral(req.params.id),
        dbService.listExams(req.params.id),
      ]);
      res.json({ ...outcome, referral, exams });
    } catch (error: any) {
      const code = error?.code as string | undefined;
      const status =
        code === 'NOT_FOUND'
          ? 404
          : code === 'NO_FETCHED_RESULTS' || code === 'NO_CREDENTIALS'
          ? 422
          : 502;
      res.status(status).json({
        error: error?.message || 'Σφάλμα ακύρωσης αποτελεσμάτων',
        code: code || 'CANCEL_FAILED',
      });
    }
  }
);

/** Διαγραφή παραπεμπτικού */
app.delete('/api/referrals/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    // Δεν επιτρέπεται διαγραφή μερικώς/ολικώς εκτελεσμένου παραπεμπτικού
    const referral = await dbService.getReferral(req.params.id);
    if (!referral) {
      res.status(404).json({ error: 'Το παραπεμπτικό δεν βρέθηκε', code: 'NOT_FOUND' });
      return;
    }
    if (
      referral.status === 'partially_executed' ||
      referral.status === 'fully_executed'
    ) {
      res.status(409).json({
        error:
          'Το παραπεμπτικό είναι εκτελεσμένο στον φορέα και δεν μπορεί να διαγραφεί. ' +
          'Ακυρώστε πρώτα την εκτέλεση από τον φορέα.',
        code: 'REFERRAL_EXECUTED',
        referral: { id: referral.id, status: referral.status, barcode: (referral as any).barcode },
      });
      return;
    }

    await dbService.deleteReferral(req.params.id);
    res.json({ message: 'Το παραπεμπτικό διαγράφηκε επιτυχώς' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== EXAMS (protected) ==========

/** Λίστα εξετάσεων (φιλτράρισμα ανά παραπεμπτικό, επίσκεψη ή ασθενή) */
app.get('/api/exams', authMiddleware(true), async (req: Request, res: Response) => {
    try {
      const referralId = req.query.referralId as string | undefined;
      const visitId = req.query.visitId as string | undefined;
      const patientId = req.query.patientId as string | undefined;
      const exams = await dbService.listExams(referralId, visitId, patientId, req.user?.uid);
      res.json({ exams, total: exams.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
});

/** Λήψη μίας εξέτασης */
app.get('/api/exams/:id', authMiddleware(), async (req: Request, res: Response) => {
    try {
      const exam = await dbService.getExam(req.params.id);
      if (!exam) {
        res.status(404).json({ error: 'Η εξέταση δεν βρέθηκε' });
        return;
      }
      res.json({ exam });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
});

/** Δημιουργία νέας εξέτασης (απαιτεί referralId) */
app.post('/api/exams', authMiddleware(), async (req: Request, res: Response) => {
    try {
      const { referralId, visitId, patientId, name, category, status, examDate, result, unit, referenceRange, parameters, notes, patientName, loincCode, examCode } = req.body;

      if (!referralId || !name) {
        res.status(400).json({ error: 'Απαιτούνται referralId και name' });
        return;
      }

      // Επαλήθευση ότι το παραπεμπτικό υπάρχει
      const referral = await dbService.getReferral(referralId);
      if (!referral) {
        res.status(400).json({ error: 'Το παραπεμπτικό δεν βρέθηκε.' });
        return;
      }

      const now = new Date().toISOString();
      let exam: Exam = {
        id: req.body.id || `exam_${Date.now()}`,
        referralId,
        visitId: visitId || referral.visitId,
        patientId: patientId || referral.patientId,
        patientName: patientName || referral.patientName || '',
        name,
        category: category || '',
        status: status || 'ordered',
        result: result || '',
        unit: unit || '',
        referenceRange: referenceRange || '',
        parameters: parameters || [],
        loincCode: loincCode || undefined,
        examCode: examCode || undefined,
        notes: notes || '',
        examDate: examDate || '',
        doctorId: req.user?.uid,
        createdAt: now,
        updatedAt: now,
      };

      // Συμπλήρωση παραμέτρων από το Master Data (μόνο για νέες εξετάσεις
      // χωρίς παραμέτρους — δεν αγγίζει υπάρχουσες καταχωρήσεις)
      if (exam.parameters && exam.parameters.length === 0) {
        try {
          exam = await examParameters.prefillExam(exam);
        } catch (err) {
          console.warn('Exam parameter prefill failed (συνεχίζουμε χωρίς):', err);
        }
      }

      const saved = await dbService.saveExam(exam);
      res.status(201).json({ exam: saved });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
});

/** Ενημέρωση εξέτασης */
app.put('/api/exams/:id', authMiddleware(), async (req: Request, res: Response) => {
    try {
      const exam = await dbService.updateExam(req.params.id, req.body);
      if (!exam) {
        res.status(404).json({ error: 'Η εξέταση δεν βρέθηκε' });
        return;
      }
      res.json({ exam });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
});

/** Διαγραφή εξέτασης */
app.delete('/api/exams/:id', authMiddleware(), async (req: Request, res: Response) => {
    try {
      // Απεσταλμένη εξέταση σε κέντρο αναφοράς δεν διαγράφεται
      const exam = await dbService.getExam(req.params.id);
      if (!exam) {
        res.status(404).json({ error: 'Η εξέταση δεν βρέθηκε', code: 'NOT_FOUND' });
        return;
      }
      if (String(exam.status) === 'sent') {
        res.status(409).json({
          error:
            'Η εξέταση έχει αποσταλεί σε κέντρο αναφοράς και δεν μπορεί να διαγραφεί.',
          code: 'EXAM_SENT',
          exam: { id: exam.id, status: exam.status, sentToCenter: (exam as any).sentToCenter },
        });
        return;
      }

      await dbService.deleteExam(req.params.id);
      res.json({ message: 'Η εξέταση διαγράφηκε επιτυχώς' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
});

// ========== LAB RESULTS (protected) ==========

app.post('/api/upload', authMiddleware(), upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Δεν βρέθηκε αρχείο' });
    }

    const format = req.body.format || 'csv';
    const patientId = req.body.patientId;

    const parseResult = await labParserFactory.parse(
      req.file.buffer.toString('utf-8'),
      format,
      { patientId }
    );

    res.json(parseResult);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/lab-results/parse', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { data, format, patientId } = req.body;

    if (!data) {
      return res.status(400).json({ error: 'Δεν βρέθηκαν δεδομένα' });
    }

    const parseResult = await labParserFactory.parse(data, format || 'json', { patientId });
    res.json(parseResult);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== ANALYSIS (protected) ==========

app.post('/api/analyze', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { results, patient, historicalResults } = req.body;

    if (!results || !Array.isArray(results)) {
      return res.status(400).json({ error: 'Απαιτούνται results (array)' });
    }
    if (!patient) {
      return res.status(400).json({ error: 'Απαιτούνται στοιχεία ασθενούς' });
    }

    // Rule-based analysis
    const analyses = ruleEngine.analyzeMultiple(results, patient);

    // ML analysis (if historical data available)
    const mlAnalysis = mlEngine.analyze(results, historicalResults || {});

    // Generate report
    const diagnosticReport = ruleEngine.generateReport(patient, results, analyses);
    const summary = ruleEngine.createLabResultSummary(analyses);

    res.json({
      analyses,
      mlAnalysis,
      diagnosticReport,
      summary,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/rule-based', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { results, patient } = req.body;

    if (!results || !patient) {
      return res.status(400).json({ error: 'Απαιτούνται results και patient' });
    }

    const analyses = ruleEngine.analyzeMultiple(results, patient);
    const summary = ruleEngine.createLabResultSummary(analyses);

    res.json({ analyses, summary });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/ml', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { results, historicalResults } = req.body;

    if (!results) {
      return res.status(400).json({ error: 'Απαιτούνται results' });
    }

    const mlAnalysis = mlEngine.analyze(results, historicalResults || {});
    res.json(mlAnalysis);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== REPORTS (protected) ==========

app.post('/api/reports/generate', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const { report, format } = req.body;

    if (!report) {
      return res.status(400).json({ error: 'Απαιτείται diagnosticReport' });
    }

    const generated = reportGenerator.generate(report, format || 'html');
    res.json(generated);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========== REFERENCE RANGES ==========

app.get('/api/reference-ranges', (_req: Request, res: Response) => {
  const ranges = Object.fromEntries(referenceRangeManager.getAllRanges());
  res.json({ ranges, count: referenceRangeManager.count });
});

app.get('/api/reference-ranges/:testCode', (req: Request, res: Response) => {
  const range = referenceRangeManager.getRange(req.params.testCode);
  if (!range) {
    return res.status(404).json({ error: 'Δεν βρέθηκε reference range' });
  }
  res.json(range);
});

app.get('/api/reference-ranges/:testCode/patient/:patientId', (req: Request, res: Response) => {
  // TODO: Fetch patient from Firebase, for now return base range
  const range = referenceRangeManager.getRange(req.params.testCode);
  if (!range) {
    return res.status(404).json({ error: 'Δεν βρέθηκε reference range' });
  }
  res.json(range);
});

app.post('/api/reference-ranges', authMiddleware(), requireRole('admin', 'lab_technician'), (req: Request, res: Response) => {
  const { testCode, range } = req.body;
  if (!testCode || !range) {
    return res.status(400).json({ error: 'Απαιτούνται testCode και range' });
  }
  referenceRangeManager.setRange(testCode, range);
  res.status(201).json({ message: 'Επιτυχής ενημέρωση', testCode });
});

// ========== SUPPORTED FORMATS ==========

app.get('/api/formats', (_req: Request, res: Response) => {
  res.json({
    supportedFormats: labParserFactory.getSupportedFormats(),
    supportedReportFormats: ['json', 'html', 'csv'],
  });
});

// ============================================================
// ============================================================
// LOINC SEARCH – από το Exam Catalog (Firebase + τοπική cache)
// Τα δεδομένα προέρχονται από το ΗΔΙΚΑ Lab Data Repository API
// ============================================================

import { loincCache } from '../services/loinc-cache.service';
import { examCatalog } from '../services/exam-catalog.service';
import { examLoinc } from '../services/exam-loinc.service';
import { examParameters } from '../services/exam-parameters.service';

interface LoincResult {
  loincNum: string;
  component: string;
  property: string;
  timeAspect: string;
  system: string;
  scaleType: string;
  methodType: string;
  class: string;
  longCommonName: string;
  greekName: string;
}

app.get('/api/loinc/search', (req: Request, res: Response) => {
  try {
    const q = (req.query.q as string || '').trim();
    const source = (req.query.source as string || 'exam-catalog').trim();

    if (!q || q.length < 2) {
      res.json({ results: [], total: 0 });
      return;
    }

    // ── Source: exam-loinc (απευθείας από το masterdata LOINC endpoint) ──
    if (source === 'exam-loinc') {
      if (!examLoinc.isLoaded) {
        res.json({ results: [], total: 0, recordsFound: 0, message: 'Exam LOINC catalog not loaded — run sync first' });
        return;
      }

      const loincResults = examLoinc.searchExams(q, 20);

      if (loincResults.length === 0) {
        // Fallback to local LOINC cache
        const localResults = loincCache.searchLocal(q, 20);
        res.json({
          results: localResults.map(r => ({
            loincNum: r.loincCode,
            component: r.component,
            property: r.property || '',
            timeAspect: r.timeAspect || '',
            system: r.system,
            scaleType: r.scale || '',
            methodType: r.method || '',
            class: r.loincClass || '',
            longCommonName: r.longName || r.description || '',
            greekName: `${r.component}${r.system ? ` (${r.system})` : ''}`,
            examCode: '',
          })),
          total: localResults.length,
          recordsFound: localResults.length,
          source: 'exam-loinc',
        });
        return;
      }

      const results = loincResults.map(r => ({
        loincNum: r.loincCode,
        component: r.loincComponent,
        property: '',
        timeAspect: '',
        system: r.loincSystem,
        scaleType: r.loincScale,
        methodType: r.loincMethod,
        class: r.loincClass,
        longCommonName: r.longName,
        greekName: r.greekName,
        examCode: r.examCode || '',
      }));

      res.json({ results, total: results.length, recordsFound: results.length, source: 'exam-loinc' });
      return;
    }

    // ── Source: exam-catalog (default – εξετάσεις με LOINC από ΗΔΙΚΑ) ──
    const examResults = examCatalog.searchExams(q, 20);

    // Αν δεν βρέθηκαν αποτελέσματα, δοκιμάζουμε και την LOINC cache
    if (examResults.length === 0) {
      const localResults = loincCache.searchLocal(q, 20);
      res.json({
        results: localResults.map(r => ({
          loincNum: r.loincCode,
          component: r.component,
          property: r.property || '',
          timeAspect: r.timeAspect || '',
          system: r.system,
          scaleType: r.scale || '',
          methodType: r.method || '',
          class: r.loincClass || '',
          longCommonName: r.longName || r.description || '',
          greekName: `${r.component}${r.system ? ` (${r.system})` : ''}`,
          examCode: '', // δεν έχουμε examCode για LOINC cache entries
        })),
        total: localResults.length,
        recordsFound: localResults.length,
        source: 'exam-catalog',
      });
      return;
    }

    // Μετατροπή των exam results σε LoincResult (με examCode για τα parameters)
    const results = examResults.map(er => {
      const entry = examCatalog.getExam(er.examCode);
      const primaryLoinc = entry?.suggestedLoincs?.[0];

      return {
        loincNum: er.loincCode,
        component: primaryLoinc?.loincComponent || er.examDescription,
        property: primaryLoinc?.loincScale || '',
        timeAspect: '',
        system: primaryLoinc?.loincSystem || '',
        scaleType: primaryLoinc?.loincScale || '',
        methodType: primaryLoinc?.loincMethod || '',
        class: primaryLoinc?.loincClass || '',
        longCommonName: primaryLoinc?.longName || er.examDescription,
        greekName: er.examDescription,
        examCode: er.examCode, // κωδικός εξέτασης για lookup παραμέτρων
      };
    });

    res.json({ results, total: results.length, recordsFound: results.length, source: 'exam-catalog' });
  } catch (err: any) {
    console.error('LOINC search error:', err);
    res.status(500).json({ error: 'Σφάλμα αναζήτησης LOINC' });
  }
});

// ============================================================
// LOINC PARAMETERS – από το Exam Catalog (suggested LOINCs)
// Τα ονόματα των παραμέτρων επιλύονται από την LOINC cache
// ============================================================

app.get('/api/loinc/parameters', (req: Request, res: Response) => {
  try {
    const loincNum = (req.query.loincNum as string || '').trim();
    const examCode = (req.query.examCode as string || '').trim();
    const source = (req.query.source as string || 'exam-catalog').trim();

    if (!loincNum && !examCode) {
      res.json({ loincNum: '', parameters: [], title: '' });
      return;
    }

    // Get Greek name from local LOINC cache
    const cachedName = loincNum ? loincCache.getGreekName(loincNum) : '';
    let greekTitle = cachedName ? cachedName.replace(/\s*\(.*?\)\s*$/, '').trim() : '';

    // Αναζήτηση παραμέτρων
    let suggestedLoincs: any[] = [];
    let effectiveExamCode = examCode;

    // ── exam-loinc source: παράμετροι από loincsExaminations ──
    if (source === 'exam-loinc' && loincNum) {
      // Synthetic key "exam:NNN" για ομαδοποιημένα αποτελέσματα
      if (loincNum.startsWith('exam:')) {
        const examId = parseInt(loincNum.replace('exam:', ''), 10);
        if (!isNaN(examId)) {
          const examTitle = examLoinc.getExaminationTitle(examId);
          greekTitle = examTitle || greekTitle;
          const elParams = examLoinc.getParametersByExamId(examId);
          if (elParams.length > 0) {
            const params = elParams.map((p: any) => ({
              loincNum: p.loincCode || '',
              name: p.loincComponent
                ? `${p.loincComponent}${p.loincSystem ? ` (${p.loincSystem})` : ''}`
                : p.longName || p.loincCode || '',
              type: 'decimal',
            }));
            res.json({ loincNum, title: greekTitle, parameters: params, source: 'exam-loinc' });
            return;
          }
        }
        res.json({ loincNum, title: greekTitle, parameters: [], source: 'exam-loinc' });
        return;
      }

      const loincEntry = examLoinc.getEntry(loincNum);
      const elParams = examLoinc.getParameters(loincNum);

      // Το title είναι το examinationDescription (η εξέταση-γονέας), όχι το loincComponent
      if (loincEntry && loincEntry.loincsExaminations && loincEntry.loincsExaminations.length > 0) {
        greekTitle = loincEntry.loincsExaminations[0].examinationDescription || loincEntry.loincComponent;
      } else if (loincEntry) {
        greekTitle = greekTitle || loincEntry.loincComponent;
      }

      if (elParams.length > 0) {
        const parameters = elParams.map((p: any) => ({
          loincNum: p.loincCode || '',
          name: p.loincComponent
            ? `${p.loincComponent}${p.loincSystem ? ` (${p.loincSystem})` : ''}`
            : p.longName || p.loincCode || '',
          type: 'decimal',
        }));

        res.json({ loincNum, title: greekTitle, parameters, source: 'exam-loinc' });
        return;
      }
      // Κανένα loincsExaminations → κενές παράμετροι
      res.json({ loincNum, title: greekTitle, parameters: [], source: 'exam-loinc' });
      return;
    }

    // ── exam-catalog source: παράμετροι από suggestedLoincs ──
    if (effectiveExamCode) {
      // Απευθείας lookup με examCode — το πιο αξιόπιστο
      const entry = examCatalog.getExam(effectiveExamCode);
      if (entry) {
        greekTitle = greekTitle || entry.examDescription;
        // Επιστρέφουμε ΟΛΑ τα suggested LOINCs ως παραμέτρους
        suggestedLoincs = entry.suggestedLoincs;
      }
    } else if (loincNum) {
      // Fallback: αναζήτηση με loincNum
      suggestedLoincs = examCatalog.getParameters(loincNum);
    }

    // Manual Greek fallback for common CBC parameters
    const manualGreekNames: Record<string, string> = {
      '32623-1': 'Μέσος όγκος αιμοπεταλίων MPV (Αίμα, Αυτόματη καταμέτρηση)',
      '4544-3': 'Αιματοκρίτης HCT (Αίμα, Αυτόματη καταμέτρηση)',
      '786-4': 'Μέση πυκνότητα αιμοσφαιρίνης MCHC (Ερυθρά, Αυτόματη καταμέτρηση)',
      '787-2': 'Μέσος όγκος ερυθροκυττάρων MCV (Ερυθρά, Αυτόματη καταμέτρηση)',
      '788-0': 'Εύρος κατανομής ερυθροκυττάρων RDW (Ερυθρά, Αυτόματη καταμέτρηση)',
    };

    const parameters = suggestedLoincs.map((sl: any) => {
      let name = '';
      // 1. Manual Greek fallback
      if (sl.loincCode && manualGreekNames[sl.loincCode]) {
        name = manualGreekNames[sl.loincCode];
      }
      // 2. LOINC name cache
      if (!name && sl.loincCode) {
        const gn = loincCache.getGreekName(sl.loincCode);
        if (gn && !/^[A-Za-z]/.test(gn)) { // πρέπει να ξεκινάει με ελληνικό χαρακτήρα
          name = gn;
        }
      }
      // 3. Fallback: loincComponent + loincSystem από τα δεδομένα ΗΔΙΚΑ
      if (!name) {
        name = sl.loincComponent
          ? `${sl.loincComponent}${sl.loincSystem ? ` (${sl.loincSystem})` : ''}`
          : sl.longName || sl.loincCode || '';
      }

      return {
        loincNum: sl.loincCode || '',
        name,
        type: 'decimal',
      };
    });

    res.json({ loincNum: loincNum || suggestedLoincs[0]?.loincCode || '', title: greekTitle, parameters });
  } catch (err: any) {
    console.error('LOINC parameters error:', err);
    const loincNum = (req.query.loincNum as string || '').trim();
    const cachedName = loincNum ? loincCache.getGreekName(loincNum) : '';
    res.json({
      loincNum,
      title: cachedName ? cachedName.replace(/\s*\(.*?\)\s*$/, '').trim() : '',
      parameters: [],
    });
  }
});

// ============================================================
// LOINC LOCAL SEARCH – search cached Lab Data Repository codes
// ============================================================

app.get('/api/loinc/local-search', (req: Request, res: Response) => {
  const q = (req.query.q as string || '').trim();
  const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

  if (!q || q.length < 2) {
    res.json({ results: [], total: 0 });
    return;
  }

  const results = loincCache.searchLocal(q, limit);
  res.json({ results, total: results.length });
});

// ============================================================
// LOINC SYNC – sync all LOINC codes from Lab Data Repository
// ============================================================

app.post('/api/loinc/sync', async (_req: Request, res: Response) => {
  try {
    res.json({ status: 'started', message: 'Ο συγχρονισμός ξεκίνησε στο παρασκήνιο.' });

    loincCache.syncFromApi((page, totalPages, count) => {
      console.log(`🔄 LOINC sync progress: page ${page}/${totalPages} (${count} codes cached)`);
    }).then(result => {
      console.log(`✅ LOINC sync completed: ${result.total} codes in ${result.pages} pages`);
    }).catch(err => {
      console.error('❌ LOINC sync failed:', err);
    });
  } catch (err: any) {
    console.error('LOINC sync error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Σφάλμα συγχρονισμού LOINC' });
    }
  }
});

// ============================================================
// LOINC SYNC STATUS
// ============================================================

app.get('/api/loinc/sync-status', (_req: Request, res: Response) => {
  res.json({
    loaded: loincCache.isLoaded,
    cacheSize: loincCache.cacheSize,
  });
});

// ============================================================
// EXAM CATALOG – συγχρονισμός εξετάσεων από ΗΔΙΚΑ → Firebase
// ============================================================

app.post('/api/exam-catalog/sync', async (_req: Request, res: Response) => {
  try {
    res.json({ status: 'started', message: 'Ο συγχρονισμός του καταλόγου εξετάσεων ξεκίνησε.' });

    examCatalog.syncFromApi((page, totalPages, count) => {
      console.log(`📋 Exam catalog sync: page ${page}/${totalPages} (${count} entries)`);
    }).then(result => {
      console.log(`✅ Exam catalog sync complete: ${result.total} exams`);
    }).catch(err => {
      console.error('❌ Exam catalog sync failed:', err);
    });
  } catch (err: any) {
    console.error('Exam catalog sync error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Σφάλμα συγχρονισμού καταλόγου εξετάσεων' });
    }
  }
});

app.get('/api/exam-catalog/status', (_req: Request, res: Response) => {
  res.json({
    loaded: examCatalog.isLoaded,
    size: examCatalog.size,
  });
});

// ============================================================
// EXAM LOINC – συγχρονισμός LOINC masterdata → Firestore exam_loinc
// ============================================================

app.post('/api/exam-loinc/sync', async (_req: Request, res: Response) => {
  try {
    if (examLoinc.isSyncing) {
      res.json({ status: 'busy', message: 'Ο συγχρονισμός είναι ήδη σε εξέλιξη.', progress: examLoinc.progress });
      return;
    }

    res.json({ status: 'started', message: 'Ο συγχρονισμός του exam LOINC ξεκίνησε.' });

    examLoinc.syncFromApi((page, totalPages, count) => {
      console.log(`📋 Exam LOINC sync: page ${page}/${totalPages} (${count} entries)`);
    }).then(result => {
      console.log(`✅ Exam LOINC sync complete: ${result.total} entries`);
    }).catch(err => {
      console.error('❌ Exam LOINC sync failed:', err);
    });
  } catch (err: any) {
    console.error('Exam LOINC sync error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Σφάλμα συγχρονισμού exam LOINC' });
    }
  }
});

app.get('/api/exam-loinc/status', (_req: Request, res: Response) => {
  res.json({
    loaded: examLoinc.isLoaded,
    size: examLoinc.size,
    syncing: examLoinc.isSyncing,
    progress: examLoinc.progress,
  });
});

// ============================================================
// ADMIN SYNC – προστατευμένοι endpoints για διαχειριστές
// ============================================================

/**
 * GET /api/admin/sync/status
 * Επιστρέφει την κατάσταση και για τους δύο πίνακες.
 */
app.get('/api/admin/sync/status', authMiddleware(), requireRole('admin'), async (_req: Request, res: Response) => {
  let parameterStats: Record<string, any> = {
    examCount: 0,
    parameterCount: 0,
    examsWithParameters: 0,
    lastSyncedAt: null,
    syncing: examParameters.isSyncing,
    progress: examParameters.currentProgress,
  };
  try {
    parameterStats = await examParameters.getStats();
  } catch (err) {
    console.warn('Exam parameter stats unavailable:', err);
  }

  res.json({
    examCatalog: {
      loaded: examCatalog.isLoaded,
      size: examCatalog.size,
      syncing: examCatalog.isSyncing,
      progress: examCatalog.syncProgress,
    },
    examLoinc: {
      loaded: examLoinc.isLoaded,
      size: examLoinc.size,
      syncing: examLoinc.isSyncing,
      progress: examLoinc.progress,
    },
    examParameters: parameterStats,
  });
});

/**
 * POST /api/admin/sync/exam-catalog
 * Συγχρονισμός του exam_catalog από το ΗΔΙΚΑ API → PostgreSQL.
 * Body: { offset?: number } — προαιρετικό, σελίδα έναρξης (1-based).
 */
app.post('/api/admin/sync/exam-catalog', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const { offset } = req.body || {};
    const startPage = offset ? Math.max(1, parseInt(String(offset), 10)) : 1;

    res.json({
      status: 'started',
      message: startPage > 1
        ? `Ο συγχρονισμός του καταλόγου εξετάσεων ξεκίνησε από τη σελίδα ${startPage}.`
        : 'Ο συγχρονισμός του καταλόγου εξετάσεων ξεκίνησε.',
      startPage,
    });

    examCatalog.syncFromApi(
      (page, totalPages, count) => {
        console.log(`📋 [Admin] Exam catalog sync: page ${page}/${totalPages} (${count} entries)`);
      },
      startPage,
    ).then(result => {
      console.log(`✅ [Admin] Exam catalog sync complete: ${result.total} exams (pages ${result.startPage}–${result.endPage})`);
    }).catch(err => {
      console.error('❌ [Admin] Exam catalog sync failed:', err);
    });
  } catch (err: any) {
    console.error('[Admin] Exam catalog sync error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Σφάλμα συγχρονισμού καταλόγου εξετάσεων' });
    }
  }
});

/**
 * POST /api/admin/sync/exam-loinc
 * Συγχρονισμός του exam_loinc από το ΗΔΙΚΑ masterdata → τοπικός δίσκος.
 * Πάντα ολοκληρωτική μεταφορά (χωρίς offset).
 */
app.post('/api/admin/sync/exam-loinc', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    if (examLoinc.isSyncing) {
      res.json({
        status: 'busy',
        message: 'Ο συγχρονισμός είναι ήδη σε εξέλιξη.',
        progress: examLoinc.progress,
      });
      return;
    }

    res.json({
      status: 'started',
      message: 'Ο συγχρονισμός του exam LOINC ξεκίνησε (ολοκληρωτική μεταφορά).',
      startPage: 1,
    });

    examLoinc.syncFromApi(
      (page, totalPages, count) => {
        console.log(`📋 [Admin] Exam LOINC sync: page ${page}/${totalPages} (${count} entries)`);
      },
      1, // Πάντα από την αρχή, χωρίς offset
    ).then(result => {
      console.log(`✅ [Admin] Exam LOINC sync complete: ${result.total} entries (pages ${result.startPage}–${result.endPage})`);
    }).catch(err => {
      console.error('❌ [Admin] Exam LOINC sync failed:', err);
    });
  } catch (err: any) {
    console.error('[Admin] Exam LOINC sync error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Σφάλμα συγχρονισμού exam LOINC' });
    }
  }
});

// ============================================================
// EXAM PARAMETERS – συγχρονισμός παραμέτρων εξετάσεων από Master Data
// ============================================================

/**
 * POST /api/admin/sync/exam-parameters
 * Χτίζει τον πίνακα `exam_parameters` + εμπλουτίζει το `exam_catalog`
 * (examinationId / examinationGroup / parameterCount) από τις δύο πηγές
 * Master Data του ΗΔΙΚΑ. Εκτελείται στο παρασκήνιο.
 */
app.post(
  '/api/admin/sync/exam-parameters',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    if (examParameters.isSyncing) {
      res.status(409).json({
        status: 'busy',
        message: 'Ο συγχρονισμός παραμέτρων είναι ήδη σε εξέλιξη.',
        progress: examParameters.currentProgress,
      });
      return;
    }

    res.json({
      status: 'started',
      message: 'Ο συγχρονισμός των παραμέτρων εξετάσεων ξεκίνησε.',
    });

    examParameters
      .syncFromApi(p => {
        if (p.count > 0) {
          console.log(
            `📋 [Admin] Exam parameters sync (${p.phase}): σελίδα ${p.page}/${p.totalPages} (${p.count})`
          );
        }
      })
      .catch(err => {
        console.error('❌ [Admin] Exam parameters sync failed:', err?.message || err);
      });
  }
);

/** GET /api/admin/sync/exam-parameters/status – πρόοδος + στατιστικά */
app.get(
  '/api/admin/sync/exam-parameters/status',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    try {
      res.json(await examParameters.getStats());
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Σφάλμα ανάγνωσης κατάστασης' });
    }
  }
);

/**
 * GET /api/exam-parameters/:examCode
 * Παράμετροι εξέτασης από το Master Data (για prefill στη φόρμα εξέτασης).
 */
app.get('/api/exam-parameters/:examCode', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const examCode = String(req.params.examCode || '').trim();
    if (!examCode) {
      res.status(400).json({ error: 'Απαιτείται examCode', code: 'VALIDATION_ERROR' });
      return;
    }

    const [parameters, meta] = await Promise.all([
      examParameters.getExamParameters(examCode),
      dbService.getExamMasterMeta(examCode),
    ]);

    res.json({
      examCode,
      examDescription: meta?.examDescription ?? null,
      edapyCode: meta?.edapyCode ?? null,
      examinationId: meta?.examinationId ?? null,
      examinationGroup: meta?.examinationGroup ?? null,
      parameters,
      total: parameters.length,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Σφάλμα ανάγνωσης παραμέτρων εξέτασης' });
  }
});

// ============================================================
// REFERENCE CENTERS — αποστολή εξετάσεων σε κέντρο αναφοράς (SLIS)
// ============================================================

/** GET /api/reference-centers — κέντρα που έχουν οριστεί για τον χρήστη (χωρίς κωδικούς) */
app.get('/api/reference-centers', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const userId = req.user!.authUserId || req.user!.uid;
    const [centers, overrides] = await Promise.all([
      dbService.listReferenceCenters(),
      dbService.listUserReferenceCenterConfigs(userId),
    ]);

    // Μόνο όσα έχουν ρυθμιστεί για τον συγκεκριμένο χρήστη.
    const configured = centers.filter(center => {
      const override = overrides[center.id];
      return Boolean(override && Object.keys(override).length > 0);
    });

    res.json({
      centers: configured.map(center => {
        const merged = { ...center.config, ...(overrides[center.id] || {}) };
        const {
          password,
          documentsPassword,
          resultsToken,
          vivaApiKey,
          vivaClientSecret,
          vivaMerchantId,
          vivaClientId,
          vivaSourceCode,
          vivaEnvironment,
          ...safeConfig
        } = merged;
        return {
          ...center,
          config: {
            ...safeConfig,
            hasPassword: Boolean(password),
            hasDocumentsPassword: Boolean(documentsPassword),
          },
        };
      }),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** GET /api/admin/reference-centers — κοινές ρυθμίσεις κέντρων (κωδικοί μασκαρισμένοι) */
app.get(
  '/api/admin/reference-centers',
  authMiddleware(),
  requireRole('admin'),
  async (_req: Request, res: Response) => {
    try {
      const centers = await dbService.listReferenceCenters();
      res.json({
        centers: centers.map(center => ({
          id: center.id,
          name: center.name,
          url: center.url,
          active: center.active,
          protocol: center.protocol,
          config: {
            resultsUrl: center.config?.resultsUrl || '',
            documentsUrl: center.config?.documentsUrl || '',
            documentsUsername: center.config?.documentsUsername || '',
            hasDocumentsPassword: Boolean(center.config?.documentsPassword),
            requestType: center.config?.requestType || '',
            requiresUser: Boolean(center.config?.requiresUser),
            vatNumber: center.config?.vatNumber || '',
            taxOffice: center.config?.taxOffice || '',
            address: center.config?.address || '',
            city: center.config?.city || '',
            postalCode: center.config?.postalCode || '',
            phone: center.config?.phone || '',
            email: center.config?.email || '',
            website: center.config?.website || '',
            logoUrl: center.config?.logoUrl || '',
            vivaEnvironment: center.config?.vivaEnvironment || '',
            vivaMerchantId: center.config?.vivaMerchantId || '',
            vivaClientId: center.config?.vivaClientId || '',
            vivaSourceCode: center.config?.vivaSourceCode || '',
            hasVivaApiKey: Boolean(center.config?.vivaApiKey),
            hasVivaClientSecret: Boolean(center.config?.vivaClientSecret),
          },
        })),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** Ρυθμίσεις κέντρου **ανά χρήστη** (SENDERCODE, PASSWORD, barcode κ.λπ.) */
const USER_CENTER_KEYS = [
  'senderCode',
  'password',
  'action',
  'requestor',
  'username',
  'documentsCode',
  'barcodeType',
  'barcodeWidthMm',
  'barcodeHeightMm',
  'barcodeShowText',
  'barcodeCopies',
] as const;

app.get(
  '/api/admin/users/:uid/reference-centers',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const userId = profile.id || profile.uid;
      const [centers, overrides] = await Promise.all([
        dbService.listReferenceCenters(),
        dbService.listUserReferenceCenterConfigs(userId),
      ]);

      res.json({
        user: {
          uid: profile.uid,
          id: profile.id,
          email: profile.email,
          displayName: profile.displayName,
        },
        centers: centers.map(center => {
          const override = overrides[center.id] || {};
          const merged = { ...center.config, ...override };
          return {
            id: center.id,
            name: center.name,
            active: center.active,
            /** Έχει οριστεί το κέντρο για τον συγκεκριμένο χρήστη; */
            configured: Object.keys(override).length > 0,
            /** Τι ισχύει τελικά για τον χρήστη (χωρίς τα passwords) */
            effective: {
              senderCode: merged.senderCode || '',
              action: merged.action ?? 1,
              requestor: merged.requestor || '',
              username: merged.username || '',
              hasPassword: Boolean(merged.password),
              documentsCode: merged.documentsCode || '',
              barcodeType: merged.barcodeType || 'CODE128',
              barcodeWidthMm: merged.barcodeWidthMm ?? 50,
              barcodeHeightMm: merged.barcodeHeightMm ?? 15,
              barcodeShowText: merged.barcodeShowText !== false,
              barcodeCopies: merged.barcodeCopies ?? 1,
            },
            /** Μόνο ό,τι έχει ορίσει ο admin για τον συγκεκριμένο χρήστη */
            override: {
              senderCode: override.senderCode || '',
              action: override.action ?? null,
              requestor: override.requestor || '',
              username: override.username || '',
              hasPassword: Boolean(override.password),
              documentsCode: override.documentsCode || '',
              barcodeType: override.barcodeType || '',
              barcodeWidthMm: override.barcodeWidthMm ?? null,
              barcodeHeightMm: override.barcodeHeightMm ?? null,
              barcodeShowText:
                override.barcodeShowText === undefined ? null : Boolean(override.barcodeShowText),
              barcodeCopies: override.barcodeCopies ?? null,
            },
            hasOverride: Object.keys(override).length > 0,
          };
        }),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

app.put(
  '/api/admin/users/:uid/reference-centers/:centerId',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const center = await dbService.getReferenceCenter(req.params.centerId);
      if (!center) {
        res.status(404).json({ error: 'Το κέντρο δεν βρέθηκε' });
        return;
      }

      const body = req.body || {};
      const patch: Record<string, any> = {};

      if (typeof body.senderCode === 'string') {
        const senderCode = body.senderCode.replace(/\D/g, '').slice(0, 4);
        patch.senderCode = senderCode ? senderCode.padStart(4, '0') : '';
      }
      if (typeof body.password === 'string' && body.password.trim()) {
        patch.password = body.password.trim();
      }
      if (body.action !== undefined && body.action !== null && body.action !== '') {
        patch.action = Number(body.action) || 1;
      }
      if (typeof body.requestor === 'string') patch.requestor = body.requestor.trim();
      if (typeof body.username === 'string') patch.username = body.username.trim();
      if (typeof body.documentsCode === 'string') {
        patch.documentsCode = body.documentsCode.trim();
      }
      if (typeof body.barcodeType === 'string' && body.barcodeType.trim()) {
        patch.barcodeType = body.barcodeType.trim();
      }
      if (body.barcodeWidthMm !== undefined && body.barcodeWidthMm !== '') {
        patch.barcodeWidthMm = Math.max(1, Number(body.barcodeWidthMm) || 50);
      }
      if (body.barcodeHeightMm !== undefined && body.barcodeHeightMm !== '') {
        patch.barcodeHeightMm = Math.max(1, Number(body.barcodeHeightMm) || 15);
      }
      if (body.barcodeShowText !== undefined) {
        patch.barcodeShowText = Boolean(body.barcodeShowText);
      }
      if (body.barcodeCopies !== undefined && body.barcodeCopies !== '') {
        patch.barcodeCopies = Math.min(100, Math.max(1, Math.floor(Number(body.barcodeCopies) || 1)));
      }

      const unknown = Object.keys(patch).filter(
        key => !USER_CENTER_KEYS.includes(key as (typeof USER_CENTER_KEYS)[number])
      );
      if (unknown.length > 0) {
        res.status(400).json({ error: `Μη έγκυρα πεδία: ${unknown.join(', ')}` });
        return;
      }

      if (Object.keys(patch).length === 0) {
        res.status(400).json({ error: 'Δεν δόθηκαν πεδία προς αποθήκευση', code: 'VALIDATION_ERROR' });
        return;
      }

      const userId = profile.id || profile.uid;
      await dbService.saveUserReferenceCenterConfig(userId, center.id, patch);

      console.log(
        `🧾 [Admin] ${req.user!.email} ενημέρωσε τις ρυθμίσεις «${center.name}» για τον χρήστη ${profile.email}`
      );

      res.json({ message: 'Οι ρυθμίσεις του κέντρου αποθηκεύτηκαν', centerId: center.id });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

app.delete(
  '/api/admin/users/:uid/reference-centers/:centerId',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const profile = await dbService.getUserProfile(req.params.uid);
      if (!profile) {
        res.status(404).json({ error: 'Ο χρήστης δεν βρέθηκε' });
        return;
      }

      const userId = profile.id || profile.uid;
      await dbService.deleteUserReferenceCenterConfig(userId, req.params.centerId);

      res.json({
        message: 'Η ρύθμιση του κέντρου καταργήθηκε για τον χρήστη',
        configured: false,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** GET /api/reference-centers/:id/worklist?date=YYYY-MM-DD
 * Λίστα εργασίας: παραπεμπτικά & εξετάσεις που στάλθηκαν στο κέντρο τη συγκεκριμένη ημέρα.
 */
app.get(
  '/api/reference-centers/:id/worklist',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const center = await dbService.getReferenceCenter(req.params.id);
      if (!center) {
        res.status(404).json({ error: 'Το κέντρο αναφοράς δεν βρέθηκε' });
        return;
      }

      const dateParam = String(req.query.date || '').trim();
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateParam);
      if (!match) {
        res.status(400).json({ error: 'Απαιτείται παράμετρος date (YYYY-MM-DD)' });
        return;
      }

      const [, year, month, day] = match;
      const fromIso = new Date(Number(year), Number(month) - 1, Number(day), 0, 0, 0, 0).toISOString();
      const toIso = new Date(Number(year), Number(month) - 1, Number(day), 23, 59, 59, 999).toISOString();

      const doctorId = req.user?.role === 'admin' ? undefined : req.user?.uid;
      const exams = await dbService.listExamsSentToCenter(center.id, fromIso, toIso, doctorId);

      const examIds = exams.map(exam => exam.referralId).filter(Boolean);
      const referralIds = Array.from(new Set(examIds));
      const referrals = await Promise.all(referralIds.map(id => dbService.getReferral(id)));

      const grouped = new Map<string, typeof exams>();
      for (const exam of exams) {
        const key = exam.referralId || 'unknown';
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(exam);
      }

      const withinRange = (value?: string) => {
        if (!value) return false;
        const time = new Date(value).getTime();
        return (
          !Number.isNaN(time) &&
          time >= new Date(fromIso).getTime() &&
          time <= new Date(toIso).getTime()
        );
      };

      const items = Array.from(grouped.entries()).map(([referralId, referralExams]) => {
        const referral = referrals.find(item => item?.id === referralId) || null;
        const orders: Array<{
          centerId: string;
          centerName: string;
          orderNo: string;
          lisOrderNo?: string;
          status: string;
          sentAt: string;
          tests: Array<{ code: string; barcode?: string }>;
        }> = Array.isArray((referral as any)?.referenceOrders)
          ? (referral as any).referenceOrders.filter(
              (order: any) =>
                order.centerId === center.id && withinRange(order.sentAt)
            )
          : [];

        const testBarcodes = new Map<string, string>();
        for (const order of orders) {
          for (const test of order.tests || []) {
            if (test.barcode) testBarcodes.set(test.code, test.barcode);
          }
        }

        const sentAt =
          referralExams
            .map(exam => (exam as any).sentToCenter?.sentAt as string | undefined)
            .filter((value): value is string => Boolean(value))
            .sort()[0] || orders[0]?.sentAt;

        return {
          referralId,
          barcode: referral?.barcode,
          patientId: referral?.patientId || referralExams[0]?.patientId,
          patientName: referral?.patientName || referralExams[0]?.patientName || '',
          orderNo: orders.map(order => order.orderNo).filter(Boolean).join(', ') || undefined,
          lisOrderNo: orders.map(order => order.lisOrderNo).filter(Boolean).join(', ') || undefined,
          status: referral?.status,
          sentAt,
          exams: referralExams.map(exam => {
            const sent = (exam as any).sentToCenter || {};
            return {
              id: exam.id,
              name: exam.name,
              code: sent.code,
              loincCode: sent.loincCode || exam.loincCode,
              barcode: testBarcodes.get(sent.code),
              status: exam.status,
            };
          }),
        };
      });

      items.sort((a, b) => {
        const timeDiff = new Date(a.sentAt || 0).getTime() - new Date(b.sentAt || 0).getTime();
        return timeDiff !== 0 ? timeDiff : a.patientName.localeCompare(b.patientName, 'el');
      });

      res.json({
        center: { id: center.id, name: center.name },
        date: dateParam,
        referrals: items,
        totals: {
          referrals: items.length,
          exams: items.reduce((sum, item) => sum + item.exams.length, 0),
        },
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** PUT /api/reference-centers/:id — κοινές ρυθμίσεις κέντρου (admin) */
app.put(
  '/api/reference-centers/:id',
  authMiddleware(),
  requireRole('admin'),
  async (req: Request, res: Response) => {
    try {
      const existing = await dbService.getReferenceCenter(req.params.id);
      if (!existing) {
        res.status(404).json({ error: 'Το κέντρο δεν βρέθηκε', code: 'CENTER_NOT_FOUND' });
        return;
      }
      const { name, url, active, config } = req.body || {};
      if (url !== undefined && !String(url).trim()) {
        res.status(400).json({ error: 'Απαιτείται διεύθυνση (URL)', code: 'VALIDATION_ERROR' });
        return;
      }

      // Οι ρυθμίσεις ανά χρήστη (senderCode/password/documentsCode/barcode) δεν γράφονται εδώ.
      const GLOBAL_KEYS = [
        'requestType',
        'requiresUser',
        'resultsUrl',
        'resultsToken',
        'documentsUrl',
        'documentsUsername',
        'documentsPassword',
        'vatNumber',
        'taxOffice',
        'address',
        'city',
        'postalCode',
        'phone',
        'email',
        'website',
        'logoUrl',
        'vivaEnvironment',
        'vivaMerchantId',
        'vivaApiKey',
        'vivaClientId',
        'vivaClientSecret',
        'vivaSourceCode',
      ];
      const globalPatch: Record<string, any> = {};
      if (config && typeof config === 'object') {
        for (const key of GLOBAL_KEYS) {
          if (config[key] === undefined) continue;
          if (key === 'requiresUser') {
            globalPatch[key] = Boolean(config[key]);
            continue;
          }
          globalPatch[key] = String(config[key] ?? '').trim();
        }
        if (globalPatch.vivaEnvironment !== undefined) {
          const env = String(globalPatch.vivaEnvironment).toLowerCase();
          if (env !== '' && env !== 'demo' && env !== 'live') {
            res.status(400).json({
              error: 'Μη έγκυρο Viva environment (demo / live)',
              code: 'VALIDATION_ERROR',
            });
            return;
          }
          globalPatch.vivaEnvironment = env;
        }
      }

      await dbService.saveReferenceCenter({
        ...existing,
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(url !== undefined ? { url: String(url).trim() } : {}),
        ...(active !== undefined ? { active: Boolean(active) } : {}),
        ...(config !== undefined ? { config: { ...existing.config, ...globalPatch } } : {}),
      });
      res.json({ message: 'Το κέντρο αναφοράς αποθηκεύτηκε' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** GET /api/efulfillment… no — GET /api/referrals/:id/reference-center/preview */
app.get('/api/referrals/:id/reference-center/preview', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const centerId = String(req.query.centerId || '').trim();
    if (!centerId) {
      res.status(400).json({ error: 'Απαιτείται centerId', code: 'VALIDATION_ERROR' });
      return;
    }
    const examIds = req.query.examIds
      ? String(req.query.examIds).split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    // choices: JSON σε query (π.χ. {"exam_x":"ΓΕΝΙΚΗ ΑΙΜ"} )
    let choices: Record<string, string> | undefined;
    if (req.query.choices) {
      try {
        const parsed = JSON.parse(String(req.query.choices));
        if (parsed && typeof parsed === 'object') choices = parsed as Record<string, string>;
      } catch {
        /* ignore malformed */
      }
    }
    res.json(await previewCenterSend(centerId, req.params.id, examIds, choices));
  } catch (error: any) {
    const code = error?.code as string | undefined;
    const status =
      code === 'CENTER_NOT_FOUND' || code === 'REFERRAL_NOT_FOUND'
        ? 404
        : code === 'CENTER_NOT_CONFIGURED'
        ? 400
        : 500;
    res.status(status).json({ error: error?.message || 'Σφάλμα προεπισκόπησης', code });
  }
});

/** POST /api/referrals/:id/reference-center/send — αποστολή στο κέντρο */
app.post('/api/referrals/:id/reference-center/send', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const centerId = String(req.body?.centerId || '').trim();
    const examIds: string[] | undefined = Array.isArray(req.body?.examIds)
      ? req.body.examIds.map(String)
      : undefined;
    const choices: Record<string, string> | undefined =
      req.body?.choices && typeof req.body.choices === 'object'
        ? (req.body.choices as Record<string, string>)
        : undefined;

    if (!centerId) {
      res.status(400).json({ error: 'Απαιτείται centerId', code: 'VALIDATION_ERROR' });
      return;
    }

    const outcome = await sendReferralToCenter({
      centerId,
      referralId: req.params.id,
      examIds,
      choices,
      doctorId: req.user!.uid,
    });

    res.status(201).json({
      message:
        `Η παραγγελία στάλθηκε στο «${outcome.centerName}» ` +
        `(${outcome.tests.length} εξετάσεις, ORDERNO ${outcome.orderNo})`,
      ...outcome,
    });
  } catch (error: any) {
    const code = error?.code as string | undefined;
    const status =
      code === 'CENTER_NOT_FOUND' || code === 'REFERRAL_NOT_FOUND'
        ? 404
        : code === 'CENTER_INACTIVE' ||
          code === 'NO_CENTER_URL' ||
          code === 'NO_SENDER_CODE' ||
          code === 'NO_TESTS' ||
          code === 'AMBIGUOUS_MAPPING' ||
          code === 'PATIENT_NOT_FOUND' ||
          code === 'CENTER_NOT_CONFIGURED'
        ? 422
        : 502;
    res.status(status).json({
      error: error?.message || 'Σφάλμα αποστολής στο κέντρο αναφοράς',
      code: code || 'SEND_FAILED',
    });
  }
});

/** POST /api/referrals/:id/reference-center/fetch-results — άντληση αποτελεσμάτων από το κέντρο */
app.post('/api/referrals/:id/reference-center/fetch-results', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const centerId = String(req.body?.centerId || '').trim();
    if (!centerId) {
      res.status(400).json({ error: 'Απαιτείται centerId', code: 'VALIDATION_ERROR' });
      return;
    }
    const outcome = await fetchResultsFromCenter(centerId, req.params.id);
    res.json(outcome);
  } catch (error: any) {
    const code = error?.code as string | undefined;
    const status =
      code === 'CENTER_NOT_FOUND' || code === 'REFERRAL_NOT_FOUND'
        ? 404
        : code === 'NO_SENT_ORDER' || code === 'NO_RESULTS_URL' || code === 'CENTER_NOT_CONFIGURED'
        ? 422
        : 502;
    res.status(status).json({
      error: error?.message || 'Σφάλμα άντλησης αποτελεσμάτων από το κέντρο',
      code: code || 'FETCH_FAILED',
    });
  }
});

/**
 * GET /api/referrals/:id/analysis — ανάλυση αποτελεσμάτων παραπεμπτικού
 * (rule-based flags, trends, anomalies, patterns)
 */
app.get('/api/referrals/:id/analysis', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const analysis = await analyzeReferralResults(req.params.id);
    res.json(analysis);
  } catch (error: any) {
    const status =
      error instanceof ReferralAnalysisError && error.code === 'REFERRAL_NOT_FOUND' ? 404 : 500;
    res.status(status).json({ error: error?.message || 'Σφάλμα ανάλυσης αποτελεσμάτων' });
  }
});

// ============================================================
// FINANCE / ΤΑΜΕΙΟ — οφειλές σε κέντρα αναφοράς & φορείς,
// απαιτήσεις από ασθενείς.
// ============================================================

const FINANCE_DIRECTIONS = ['debt', 'receivable'] as const;
const FINANCE_PARTY_TYPES = ['reference_center', 'payer', 'patient', 'health_unit'] as const;
const FINANCE_STATUSES = ['pending', 'partial', 'settled', 'cancelled'] as const;

/** Μονάδες υγείας του τρέχοντος χρήστη (για ορατότητα τιμολογίων πλατφόρμας) */
async function getAccessibleHealthUnitIds(req: Request): Promise<string[] | undefined> {
  if (req.user?.role === 'admin') return undefined;
  const ids = [req.user?.uid, req.user?.authUserId].filter(Boolean) as string[];
  return getUserHealthUnitIds(ids);
}

/** Αυτόματος συγχρονισμός (1η επίσκεψη της ημέρας): τελευταίο 6μηνο */
const AUTO_SYNC_MONTHS = 6;
/** Χειροκίνητος συγχρονισμός (κουμπί «Ανανέωση»): 30ετία */
const MANUAL_SYNC_MONTHS = 360;
/** Μετά από αποτυχημένο αυτόματο συγχρονισμό, επανάληψη μετά από 1 ώρα */
const AUTO_SYNC_RETRY_MS = 60 * 60 * 1000;

const roundMoney = (value: number) => Math.round(value * 100) / 100;

/** Origin του frontend για τα success/fail URLs του Viva */
function resolveFrontendOrigin(req: Request): string {
  const origin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
  if (origin && isOriginAllowed(origin)) return origin;

  const configured = getAllowedOrigins().find(item => item !== '*' && !item.includes('*'));
  if (configured) return configured.replace(/\/+$/, '');

  return 'http://localhost:3000';
}

/** Σειριοποίηση εγγραφών Viva ανά κίνηση (webhook και verify μπορεί να τρέξουν ταυτόχρονα) */
const vivaEntryLocks = new Map<string, Promise<unknown>>();

function withVivaEntryLock<T>(entryId: string, task: () => Promise<T>): Promise<T> {
  const previous = vivaEntryLocks.get(entryId) || Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  vivaEntryLocks.set(entryId, tail);
  tail.finally(() => {
    if (vivaEntryLocks.get(entryId) === tail) vivaEntryLocks.delete(entryId);
  });
  return run;
}

/** Ο χρήστης μπορεί να δει/πληρώσει την κίνηση (οι admins βλέπουν όλες) */
async function canAccessFinanceEntry(req: Request, entry: FinanceEntry): Promise<boolean> {
  if (req.user?.role === 'admin') return true;
  if (!entry.doctorId && !entry.healthUnitId) return true;
  if (entry.doctorId && entry.doctorId === req.user?.uid) return true;
  if (entry.healthUnitId) {
    const ids = [req.user?.uid, req.user?.authUserId].filter(Boolean) as string[];
    return (await getUserHealthUnitIds(ids)).includes(entry.healthUnitId);
  }
  return false;
}

/**
 * Καταχώρηση πληρωμής από Viva Smart Checkout.
 * Idempotent: αν η συναλλαγή έχει ήδη καταχωρηθεί στην κίνηση, δεν διπλογράφεται.
 */
async function recordVivaPayment(
  transaction: VivaTransaction
): Promise<{ entry: FinanceEntry; applied: boolean }> {
  const entryId = String(transaction.merchantTrns || '').trim();
  if (!entryId) {
    throw new Error('Η πληρωμή Viva δεν περιέχει financeEntryId');
  }

  const entry = await dbService.getFinanceEntry(entryId);
  if (!entry) {
    throw new Error(`Η κίνηση ταμείου ${entryId} δεν βρέθηκε`);
  }

  const payments = entry.payments || [];
  if (payments.some(payment => payment.vivaTransactionId === transaction.transactionId)) {
    return { entry, applied: false };
  }

  if (!isVivaTransactionPaid(transaction)) {
    throw new Error(
      `Η συναλλαγή Viva δεν είναι ολοκληρωμένη (status ${transaction.statusId || '—'})`
    );
  }
  if (transaction.currencyCode && transaction.currencyCode !== '978') {
    throw new Error(`Μη υποστηριζόμενο νόμισμα Viva (${transaction.currencyCode})`);
  }

  const amount = roundMoney(transaction.amountCents / 100);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Μη έγκυρο ποσό πληρωμής από το Viva');
  }

  const now = new Date().toISOString();
  const payment: FinancePayment = {
    id: `payment_viva_${transaction.transactionId}`,
    amount,
    paidAt: now.slice(0, 10),
    method: 'Viva',
    notes: `Viva Smart Checkout · order ${transaction.orderCode || '—'}`,
    vivaOrderCode: transaction.orderCode || undefined,
    vivaTransactionId: transaction.transactionId,
    createdAt: now,
  };

  const saved = await dbService.updateFinanceEntry(entry.id, {
    paidAmount: roundMoney(entry.paidAmount + amount),
    payments: [...payments, payment],
  });

  return { entry: saved, applied: true };
}

function parseFinanceAmount(value: any): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num =
    typeof value === 'number'
      ? value
      : Number(String(value).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  return roundMoney(num);
}

/** GET /api/finance/entries — λίστα κινήσεων ταμείου (σελιδοποιημένη) */
app.get('/api/finance/entries', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const doctorId = req.user?.role === 'admin' ? undefined : req.user?.uid;
    const healthUnitIds = await getAccessibleHealthUnitIds(req);
    const direction = String(req.query.direction || '').trim();
    const partyType = String(req.query.partyType || '').trim();
    const status = String(req.query.status || '').trim();

    // all=1 → όλες οι κινήσεις (για CSV/εκτύπωση), αλλιώς μόνο η ζητούμενη σελίδα
    const all = ['1', 'true', 'yes'].includes(String(req.query.all || '').toLowerCase());

    const page = Number(req.query.page) > 0 ? Number(req.query.page) : 1;
    const pageSize = Number(req.query.pageSize) > 0 ? Number(req.query.pageSize) : 10;

    const result = await dbService.listFinanceEntriesPage(
      {
        doctorId,
        healthUnitIds,
        direction: (FINANCE_DIRECTIONS as readonly string[]).includes(direction) ? direction : undefined,
        partyType: (FINANCE_PARTY_TYPES as readonly string[]).includes(partyType) ? partyType : undefined,
        status: (FINANCE_STATUSES as readonly string[]).includes(status) ? status : undefined,
        patientId: (req.query.patientId as string) || undefined,
        referralId: (req.query.referralId as string) || undefined,
        dueFrom: (req.query.dueFrom as string) || undefined,
        dueTo: (req.query.dueTo as string) || undefined,
        year: /^\d{4}$/.test(String(req.query.year || '')) ? String(req.query.year) : undefined,
      },
      {
        page,
        pageSize,
        search: (req.query.q as string) || undefined,
        all,
      }
    );

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** GET /api/finance/years — διαθέσιμα έτη κινήσεων */
app.get('/api/finance/years', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const doctorId = req.user?.role === 'admin' ? undefined : req.user?.uid;
    const healthUnitIds = await getAccessibleHealthUnitIds(req);
    const years = await dbService.listFinanceEntryYears({ doctorId, healthUnitIds });
    res.json({ years });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** GET /api/finance/summary — σύνολα οφειλών/απαιτήσεων */
app.get('/api/finance/summary', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const doctorId = req.user?.role === 'admin' ? undefined : req.user?.uid;
    const healthUnitIds = await getAccessibleHealthUnitIds(req);
    // Τα σύνολα υπολογίζονται στη βάση (SQL aggregation) — δεν φορτώνονται όλες οι κινήσεις
    const summary = await dbService.getFinanceSummary({ doctorId, healthUnitIds });
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});


/** POST /api/finance/entries — δημιουργία κίνησης */
app.post('/api/finance/entries', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const direction = String(req.body?.direction || 'debt');
    const partyType = String(req.body?.partyType || '');
    if (!(FINANCE_DIRECTIONS as readonly string[]).includes(direction)) {
      res.status(400).json({ error: 'Μη έγκυρος τύπος κίνησης', code: 'VALIDATION_ERROR' });
      return;
    }
    if (!(FINANCE_PARTY_TYPES as readonly string[]).includes(partyType)) {
      res.status(400).json({ error: 'Μη έγκυρος αντισυμβαλλόμενος', code: 'VALIDATION_ERROR' });
      return;
    }

    const amount = parseFinanceAmount(req.body?.amount);
    if (amount === null || amount <= 0) {
      res.status(400).json({ error: 'Συμπληρώστε έγκυρο ποσό μεγαλύτερο από μηδέν', code: 'VALIDATION_ERROR' });
      return;
    }

    const paidAmount = Math.min(Math.max(0, parseFinanceAmount(req.body?.paidAmount) ?? 0), amount);
    const partyId = req.body?.partyId ? String(req.body.partyId) : undefined;
    const patientId = req.body?.patientId ? String(req.body.patientId) : undefined;
    const referralId = req.body?.referralId ? String(req.body.referralId) : undefined;

    let partyName = String(req.body?.partyName || '').trim();
    if (partyType === 'reference_center' && partyId) {
      const center = await dbService.getReferenceCenter(partyId);
      if (!center) {
        res.status(400).json({ error: 'Το κέντρο αναφοράς δεν βρέθηκε', code: 'CENTER_NOT_FOUND' });
        return;
      }
      partyName = partyName || center.name;
    }

    let patientName = String(req.body?.patientName || '').trim() || undefined;
    if (partyType === 'patient' && patientId) {
      const patient = await dbService.getPatient(patientId);
      if (!patient) {
        res.status(400).json({ error: 'Ο ασθενής δεν βρέθηκε', code: 'PATIENT_NOT_FOUND' });
        return;
      }
      patientName = patientName || `${patient.firstName} ${patient.lastName}`.trim();
      partyName = partyName || patientName;
    }

    let referralBarcode = String(req.body?.referralBarcode || '').trim() || undefined;
    if (referralId) {
      const referral = await dbService.getReferral(referralId);
      if (!referral) {
        res.status(400).json({ error: 'Το παραπεμπτικό δεν βρέθηκε', code: 'REFERRAL_NOT_FOUND' });
        return;
      }
      patientName = patientName || referral.patientName;
      referralBarcode = referralBarcode || referral.barcode;
    }

    if (!partyName) {
      res.status(400).json({
        error: 'Συμπληρώστε τον αντισυμβαλλόμενο (κέντρο, φορέα ή ασθενή)',
        code: 'VALIDATION_ERROR',
      });
      return;
    }

    const now = new Date().toISOString();
    const issueDate = String(req.body?.issueDate || '').trim() || now.slice(0, 10);
    const dueDate = String(req.body?.dueDate || '').trim() || undefined;
    const description = String(req.body?.description || '').trim() || undefined;
    const notes = String(req.body?.notes || '').trim() || undefined;

    const entry: FinanceEntry = {
      id: `finance_${Date.now()}`,
      direction: direction as FinanceEntry['direction'],
      partyType: partyType as FinanceEntry['partyType'],
      partyId,
      partyName,
      patientId: patientId || (partyType === 'patient' ? partyId : undefined),
      patientName,
      referralId,
      referralBarcode,
      description,
      amount,
      paidAmount,
      status: financeStatusFromAmounts({ amount, paidAmount }),
      issueDate,
      dueDate,
      notes,
      payments: [],
      doctorId: req.user?.uid,
      createdAt: now,
      updatedAt: now,
    };

    const saved = await dbService.saveFinanceEntry(entry);
    res.status(201).json({ entry: saved });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** PUT /api/finance/entries/:id — ενημέρωση κίνησης */
app.put('/api/finance/entries/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const existing = await dbService.getFinanceEntry(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
      return;
    }
    if (req.user?.role !== 'admin' && existing.source?.system === 'platform_billing') {
      res.status(403).json({ error: 'Τα τιμολόγια πλατφόρμας διαχειρίζονται μόνο από διαχειριστή', code: 'FORBIDDEN' });
      return;
    }
    if (req.user?.role !== 'admin' && existing.doctorId && existing.doctorId !== req.user?.uid) {
      res.status(403).json({ error: 'Δεν έχετε πρόσβαση σε αυτή την κίνηση', code: 'FORBIDDEN' });
      return;
    }

    const body = req.body || {};
    const updates: Partial<FinanceEntry> = {};

    if (body.partyType !== undefined) {
      if (!(FINANCE_PARTY_TYPES as readonly string[]).includes(String(body.partyType))) {
        res.status(400).json({ error: 'Μη έγκυρος αντισυμβαλλόμενος', code: 'VALIDATION_ERROR' });
        return;
      }
      updates.partyType = body.partyType;
    }
    if (body.partyId !== undefined) updates.partyId = body.partyId ? String(body.partyId) : undefined;
    if (body.partyName !== undefined) updates.partyName = String(body.partyName).trim();
    if (body.patientId !== undefined) updates.patientId = body.patientId ? String(body.patientId) : undefined;
    if (body.patientName !== undefined) updates.patientName = String(body.patientName).trim() || undefined;
    if (body.referralId !== undefined) updates.referralId = body.referralId ? String(body.referralId) : undefined;
    if (body.referralBarcode !== undefined) {
      updates.referralBarcode = String(body.referralBarcode).trim() || undefined;
    }
    if (body.description !== undefined) updates.description = String(body.description).trim() || undefined;
    if (body.issueDate !== undefined) updates.issueDate = String(body.issueDate).trim() || existing.issueDate;
    if (body.dueDate !== undefined) updates.dueDate = String(body.dueDate).trim() || undefined;
    if (body.notes !== undefined) updates.notes = String(body.notes).trim() || undefined;
    if (body.status !== undefined) {
      if (!(FINANCE_STATUSES as readonly string[]).includes(String(body.status))) {
        res.status(400).json({ error: 'Μη έγκυρη κατάσταση', code: 'VALIDATION_ERROR' });
        return;
      }
      updates.status = body.status as FinanceEntryStatus;
    }

    if (body.amount !== undefined) {
      const amount = parseFinanceAmount(body.amount);
      if (amount === null || amount <= 0) {
        res.status(400).json({ error: 'Συμπληρώστε έγκυρο ποσό', code: 'VALIDATION_ERROR' });
        return;
      }
      updates.amount = amount;
    }
    if (body.paidAmount !== undefined) {
      const paidAmount = parseFinanceAmount(body.paidAmount);
      if (paidAmount === null || paidAmount < 0) {
        res.status(400).json({ error: 'Μη έγκυρο εξοφλημένο ποσό', code: 'VALIDATION_ERROR' });
        return;
      }
      updates.paidAmount = paidAmount;
    }

    const finalAmount = updates.amount ?? existing.amount;
    const finalPaid = updates.paidAmount ?? existing.paidAmount;
    if (finalPaid > finalAmount + 0.005) {
      res.status(400).json({
        error: 'Το εξοφλημένο ποσό δεν μπορεί να υπερβαίνει το συνολικό ποσό',
        code: 'VALIDATION_ERROR',
      });
      return;
    }

    const saved = await dbService.updateFinanceEntry(req.params.id, updates);
    res.json({ entry: saved });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** POST /api/finance/entries/:id/payments — καταχώρηση εξόφλησης/είσπραξης */
app.post('/api/finance/entries/:id/payments', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const entry = await dbService.getFinanceEntry(req.params.id);
    if (!entry) {
      res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
      return;
    }
    if (entry.status === 'cancelled') {
      res.status(409).json({ error: 'Η κίνηση είναι ακυρωμένη', code: 'ENTRY_CANCELLED' });
      return;
    }

    const amount = parseFinanceAmount(req.body?.amount);
    if (amount === null || amount <= 0) {
      res.status(400).json({ error: 'Συμπληρώστε έγκυρο ποσό', code: 'VALIDATION_ERROR' });
      return;
    }

    const balance = roundMoney(Math.max(0, entry.amount - entry.paidAmount));
    if (amount > balance + 0.005) {
      res.status(400).json({
        error: `Το ποσό υπερβαίνει το υπόλοιπο (${balance.toFixed(2)} €)`,
        code: 'AMOUNT_EXCEEDS_BALANCE',
        balance,
      });
      return;
    }

    const now = new Date().toISOString();
    const payment: FinancePayment = {
      id: `payment_${Date.now()}`,
      amount,
      paidAt: String(req.body?.paidAt || '').trim() || now.slice(0, 10),
      method: String(req.body?.method || '').trim() || undefined,
      notes: String(req.body?.notes || '').trim() || undefined,
      createdAt: now,
    };

    const saved = await dbService.updateFinanceEntry(entry.id, {
      paidAmount: roundMoney(entry.paidAmount + amount),
      payments: [...(entry.payments || []), payment],
      status: entry.status === 'settled' ? 'settled' : entry.status,
    });

    res.status(201).json({ entry: saved, payment });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** DELETE /api/finance/entries/:id/payments/:paymentId — ακύρωση καταχώρησης */
app.delete(
  '/api/finance/entries/:id/payments/:paymentId',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      const entry = await dbService.getFinanceEntry(req.params.id);
      if (!entry) {
        res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
        return;
      }

      const payments = entry.payments || [];
      const payment = payments.find(p => p.id === req.params.paymentId);
      if (!payment) {
        res.status(404).json({ error: 'Η καταχώρηση δεν βρέθηκε', code: 'PAYMENT_NOT_FOUND' });
        return;
      }

      const remaining = payments.filter(p => p.id !== payment.id);
      const paidAmount = roundMoney(remaining.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));

      const saved = await dbService.updateFinanceEntry(entry.id, { payments: remaining, paidAmount });
      res.json({ entry: saved });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
);

/** GET /api/finance/viva/return — Success URL του payment source (Viva redirect με t/s) */
app.get('/api/finance/viva/return', async (req: Request, res: Response) => {
  const frontend = getVivaFrontendUrl();
  const transactionId = String(req.query.t || req.query.transactionId || '').trim();
  const orderCode = String(req.query.s || req.query.orderCode || '').trim();

  const redirectToFinance = (params: Record<string, string>): void => {
    const qs = new URLSearchParams(params).toString();
    res.redirect(302, `${frontend}/finance${qs ? `?${qs}` : ''}`);
  };

  if (!(await hasVivaConfig()) || !transactionId) {
    redirectToFinance({ viva: 'cancel' });
    return;
  }

  try {
    const transaction = await retrieveVivaTransaction(transactionId);
    if (!isVivaTransactionPaid(transaction)) {
      redirectToFinance({ viva: 'cancel', ...(orderCode ? { s: orderCode } : {}) });
      return;
    }

    const entryId = String(transaction.merchantTrns || '').trim();
    if (!entryId) {
      redirectToFinance({ viva: 'cancel', t: transactionId });
      return;
    }

    await withVivaEntryLock(entryId, () => recordVivaPayment(transaction));

    const params: Record<string, string> = {
      viva: 'success',
      entry: entryId,
      t: transaction.transactionId,
    };
    const finalOrderCode = transaction.orderCode || orderCode;
    if (finalOrderCode) params.s = finalOrderCode;
    redirectToFinance(params);
  } catch (error: any) {
    console.error('Viva return error:', error?.message || error);
    redirectToFinance({ viva: 'cancel', ...(transactionId ? { t: transactionId } : {}) });
  }
});

/** GET /api/finance/viva/cancel — Failure URL του payment source */
app.get('/api/finance/viva/cancel', (_req: Request, res: Response) => {
  res.redirect(302, `${getVivaFrontendUrl()}/finance?viva=cancel`);
});

/** GET /api/finance/viva/status — αν είναι ρυθμισμένες οι πληρωμές Viva (env ή κέντρα) */
app.get('/api/finance/viva/status', authMiddleware(), async (_req: Request, res: Response) => {
  const configs = await getAllVivaConfigs();
  res.json({
    configured: configs.length > 0,
    webhookConfigured: configs.length > 0,
    environment: getVivaEnvironment(),
    minAmount: VIVA_MIN_AMOUNT,
  });
});

/** GET /api/finance/viva/transactions/:transactionId — στοιχεία συναλλαγής για την απόδειξη */
app.get(
  '/api/finance/viva/transactions/:transactionId',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      if (!(await hasVivaConfig())) {
        res.status(503).json({
          error: 'Οι πληρωμές Viva δεν είναι ρυθμισμένες',
          code: 'VIVA_NOT_CONFIGURED',
        });
        return;
      }

      const transactionId = String(req.params.transactionId || '').trim();
      if (!transactionId) {
        res.status(400).json({ error: 'Λείπει το transactionId', code: 'VALIDATION_ERROR' });
        return;
      }

      const transaction = await retrieveVivaTransaction(transactionId);
      const entryId = String(transaction.merchantTrns || '').trim();
      const entry = entryId ? await dbService.getFinanceEntry(entryId) : null;
      if (!entry) {
        res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
        return;
      }
      if (!(await canAccessFinanceEntry(req, entry))) {
        res.status(403).json({ error: 'Δεν έχετε πρόσβαση σε αυτή την κίνηση', code: 'FORBIDDEN' });
        return;
      }

      const centerId =
        entry.partyType === 'reference_center' && entry.partyId
          ? entry.partyId
          : entry.source?.centerId;
      const referenceCenter = centerId ? await dbService.getReferenceCenter(centerId) : null;
      const center = referenceCenter
        ? {
            id: referenceCenter.id,
            name: referenceCenter.name,
            vatNumber: referenceCenter.config?.vatNumber || '',
            taxOffice: referenceCenter.config?.taxOffice || '',
            address: referenceCenter.config?.address || '',
            city: referenceCenter.config?.city || '',
            postalCode: referenceCenter.config?.postalCode || '',
            phone: referenceCenter.config?.phone || '',
            email: referenceCenter.config?.email || '',
            website: referenceCenter.config?.website || '',
            logoUrl: referenceCenter.config?.logoUrl || '',
          }
        : null;

      res.json({
        transaction,
        entry: {
          id: entry.id,
          partyName: entry.partyName,
          description: entry.description,
          amount: entry.amount,
          paidAmount: entry.paidAmount,
          payments: (entry.payments || []).map(payment => ({
            id: payment.id,
            amount: payment.amount,
            paidAt: payment.paidAt,
            method: payment.method,
            createdAt: payment.createdAt,
            vivaOrderCode: payment.vivaOrderCode,
            vivaTransactionId: payment.vivaTransactionId,
          })),
        },
        center,
      });
    } catch (error: any) {
      const info = describeVivaError(error);
      const status =
        info.code === 'VIVA_NOT_CONFIGURED'
          ? 503
          : info.code === 'VIVA_NOT_FOUND'
            ? 404
            : 502;
      res.status(status).json({ error: info.message, code: info.code });
    }
  }
);

/** GET /api/finance/viva/webhook — verification key που ζητά το Viva */
app.get('/api/finance/viva/webhook', async (_req: Request, res: Response) => {
  try {
    const key = await getVivaWebhookKey();
    res.json({ Key: key });
  } catch (error: any) {
    const info = describeVivaError(error);
    res.status(503).json({ error: info.message, code: info.code });
  }
});

/** POST /api/finance/viva/webhook — ειδοποιήσεις πληρωμών Viva */
app.post('/api/finance/viva/webhook', async (req: Request, res: Response) => {
  try {
    if (!(await hasVivaConfig())) {
      res.status(503).json({
        error: 'Οι πληρωμές Viva δεν είναι ρυθμισμένες',
        code: 'VIVA_NOT_CONFIGURED',
      });
      return;
    }

    const event = parseVivaWebhookEvent(req.body);
    console.log(
      `💳 Viva webhook: event ${event.eventTypeId ?? '—'} · transaction ${
        event.transactionId || '—'
      }`
    );
    if (!event.transactionId) {
      res.json({ received: true });
      return;
    }

    const transaction = await retrieveVivaTransaction(event.transactionId);
    if (!isVivaTransactionPaid(transaction)) {
      res.json({ received: true, paid: false });
      return;
    }

    const entryId = String(transaction.merchantTrns || '').trim();
    if (!entryId) {
      console.warn(
        `💳 Viva webhook: η συναλλαγή ${event.transactionId} δεν έχει merchantTrns`
      );
      res.json({ received: true });
      return;
    }

    const result = await withVivaEntryLock(entryId, () => recordVivaPayment(transaction));
    console.log(
      `💳 Viva webhook: πληρωμή ${
        result.applied ? 'καταχωρήθηκε' : 'ήταν ήδη καταχωρημένη'
      } για ${entryId}`
    );
    res.json({ received: true });
  } catch (error: any) {
    console.error('Viva webhook error:', error?.message || error);
    res.status(500).json({ error: 'Σφάλμα επεξεργασίας webhook Viva' });
  }
});

/** POST /api/finance/entries/:id/viva/checkout — Viva Smart Checkout για ανεξόφλητη κίνηση */
app.post(
  '/api/finance/entries/:id/viva/checkout',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      if (!(await hasVivaConfig())) {
        res.status(503).json({
          error: 'Οι πληρωμές Viva δεν είναι ρυθμισμένες',
          code: 'VIVA_NOT_CONFIGURED',
        });
        return;
      }

      const entry = await dbService.getFinanceEntry(req.params.id);
      if (!entry) {
        res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
        return;
      }
      if (!(await canAccessFinanceEntry(req, entry))) {
        res.status(403).json({ error: 'Δεν έχετε πρόσβαση σε αυτή την κίνηση', code: 'FORBIDDEN' });
        return;
      }
      if (entry.status === 'cancelled') {
        res.status(409).json({ error: 'Η κίνηση είναι ακυρωμένη', code: 'ENTRY_CANCELLED' });
        return;
      }

      const balance = roundMoney(Math.max(0, entry.amount - entry.paidAmount));
      if (balance <= 0.005) {
        res.status(400).json({
          error: 'Η κίνηση είναι ήδη εξοφλημένη',
          code: 'ALREADY_SETTLED',
          balance: 0,
        });
        return;
      }

      const requested =
        req.body?.amount === undefined || req.body?.amount === null || req.body?.amount === ''
          ? balance
          : parseFinanceAmount(req.body.amount);
      if (requested === null || requested <= 0) {
        res.status(400).json({ error: 'Συμπληρώστε έγκυρο ποσό', code: 'VALIDATION_ERROR' });
        return;
      }
      if (requested > balance + 0.005) {
        res.status(400).json({
          error: `Το ποσό υπερβαίνει το υπόλοιπο (${balance.toFixed(2)} €)`,
          code: 'AMOUNT_EXCEEDS_BALANCE',
          balance,
        });
        return;
      }
      if (requested < VIVA_MIN_AMOUNT) {
        res.status(400).json({
          error: `Το ελάχιστο ποσό πληρωμής με κάρτα είναι ${VIVA_MIN_AMOUNT.toFixed(2)} €`,
          code: 'AMOUNT_TOO_SMALL',
        });
        return;
      }

      const vivaConfig = await getVivaConfigForEntry(entry);
      if (!isVivaConfigComplete(vivaConfig)) {
        res.status(503).json({
          error:
            'Δεν είναι ρυθμισμένα κλειδιά Viva για το κέντρο αναφοράς (ή καθολικά στο API)',
          code: 'VIVA_NOT_CONFIGURED',
        });
        return;
      }

      const order = await createFinancePaymentOrder(
        {
          entryId: entry.id,
          partyName: entry.partyName,
          description: entry.description,
          amount: requested,
          origin: resolveFrontendOrigin(req),
          customerEmail: req.user?.email,
          customerName: req.user?.displayName || req.user?.email,
        },
        vivaConfig,
      );

      res.status(201).json({ orderCode: order.orderCode, url: order.url, amount: requested });
    } catch (error: any) {
      const info = describeVivaError(error);
      const status = info.code === 'VIVA_NOT_CONFIGURED' ? 503 : 502;
      res.status(status).json({ error: info.message, code: info.code });
    }
  }
);

/** POST /api/finance/entries/:id/viva/verify — επαλήθευση πληρωμής μετά το redirect */
app.post(
  '/api/finance/entries/:id/viva/verify',
  authMiddleware(),
  async (req: Request, res: Response) => {
    try {
      if (!(await hasVivaConfig())) {
        res.status(503).json({
          error: 'Οι πληρωμές Viva δεν είναι ρυθμισμένες',
          code: 'VIVA_NOT_CONFIGURED',
        });
        return;
      }

      const entry = await dbService.getFinanceEntry(req.params.id);
      if (!entry) {
        res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
        return;
      }
      if (!(await canAccessFinanceEntry(req, entry))) {
        res.status(403).json({ error: 'Δεν έχετε πρόσβαση σε αυτή την κίνηση', code: 'FORBIDDEN' });
        return;
      }

      const transactionId = String(req.body?.transactionId || req.body?.t || '').trim();
      const orderCode = String(req.body?.orderCode || req.body?.s || '').trim();
      if (!transactionId) {
        res.status(400).json({ error: 'Λείπει το transactionId', code: 'VALIDATION_ERROR' });
        return;
      }

      const transaction = await retrieveVivaTransaction(transactionId);
      const transactionEntryId = String(transaction.merchantTrns || '').trim();
      if (transactionEntryId !== entry.id) {
        res.status(409).json({
          error: 'Η πληρωμή δεν αντιστοιχεί σε αυτή την κίνηση',
          code: 'PAYMENT_MISMATCH',
        });
        return;
      }
      if (orderCode && transaction.orderCode && transaction.orderCode !== orderCode) {
        res.status(409).json({
          error: 'Ο κωδικός πληρωμής δεν αντιστοιχεί σε αυτή την κίνηση',
          code: 'ORDER_MISMATCH',
        });
        return;
      }
      if (!isVivaTransactionPaid(transaction)) {
        res.status(409).json({
          error: 'Η πληρωμή δεν έχει ολοκληρωθεί',
          code: 'PAYMENT_NOT_COMPLETED',
          paymentStatus: transaction.statusId || undefined,
        });
        return;
      }

      const result = await withVivaEntryLock(entry.id, () => recordVivaPayment(transaction));
      res.json({ entry: result.entry, applied: result.applied, alreadyApplied: !result.applied });
    } catch (error: any) {
      const info = describeVivaError(error);
      const status = info.code === 'VIVA_NOT_CONFIGURED' ? 503 : 502;
      res.status(status).json({ error: info.message, code: info.code });
    }
  }
);

/** POST /api/finance/viva/verify — επαλήθευση συναλλαγής (entry id από το merchantTrns) */
app.post('/api/finance/viva/verify', authMiddleware(), async (req: Request, res: Response) => {
  try {
    if (!(await hasVivaConfig())) {
      res.status(503).json({
        error: 'Οι πληρωμές Viva δεν είναι ρυθμισμένες',
        code: 'VIVA_NOT_CONFIGURED',
      });
      return;
    }

    const transactionId = String(req.body?.transactionId || req.body?.t || '').trim();
    const orderCode = String(req.body?.orderCode || req.body?.s || '').trim();
    if (!transactionId) {
      res.status(400).json({ error: 'Λείπει το transactionId', code: 'VALIDATION_ERROR' });
      return;
    }

    const transaction = await retrieveVivaTransaction(transactionId);
    const entryId = String(transaction.merchantTrns || '').trim();
    if (!entryId) {
      res.status(409).json({
        error: 'Η πληρωμή δεν αντιστοιχεί σε κίνηση ταμείου',
        code: 'PAYMENT_MISMATCH',
      });
      return;
    }

    const entry = await dbService.getFinanceEntry(entryId);
    if (!entry) {
      res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
      return;
    }
    if (!(await canAccessFinanceEntry(req, entry))) {
      res.status(403).json({ error: 'Δεν έχετε πρόσβαση σε αυτή την κίνηση', code: 'FORBIDDEN' });
      return;
    }
    if (orderCode && transaction.orderCode && transaction.orderCode !== orderCode) {
      res.status(409).json({
        error: 'Ο κωδικός πληρωμής δεν αντιστοιχεί σε αυτή την κίνηση',
        code: 'ORDER_MISMATCH',
      });
      return;
    }
    if (!isVivaTransactionPaid(transaction)) {
      res.status(409).json({
        error: 'Η πληρωμή δεν έχει ολοκληρωθεί',
        code: 'PAYMENT_NOT_COMPLETED',
        paymentStatus: transaction.statusId || undefined,
      });
      return;
    }

    const result = await withVivaEntryLock(entry.id, () => recordVivaPayment(transaction));
    res.json({ entry: result.entry, applied: result.applied, alreadyApplied: !result.applied });
  } catch (error: any) {
    const info = describeVivaError(error);
    const status = info.code === 'VIVA_NOT_CONFIGURED' ? 503 : 502;
    res.status(status).json({ error: info.message, code: info.code });
  }
});

/** DELETE /api/finance/entries/:id — διαγραφή κίνησης */
app.delete('/api/finance/entries/:id', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const existing = await dbService.getFinanceEntry(req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Η κίνηση ταμείου δεν βρέθηκε', code: 'ENTRY_NOT_FOUND' });
      return;
    }
    if (req.user?.role !== 'admin' && existing.source?.system === 'platform_billing') {
      res.status(403).json({ error: 'Τα τιμολόγια πλατφόρμας διαχειρίζονται μόνο από διαχειριστή', code: 'FORBIDDEN' });
      return;
    }
    if (req.user?.role !== 'admin' && existing.doctorId && existing.doctorId !== req.user?.uid) {
      res.status(403).json({ error: 'Δεν έχετε πρόσβαση σε αυτή την κίνηση', code: 'FORBIDDEN' });
      return;
    }

    await dbService.deleteFinanceEntry(req.params.id);
    res.json({ message: 'Η κίνηση ταμείου διαγράφηκε' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** POST /api/finance/sync — συγχρονισμός παραστατικών από κέντρα αναφοράς */
app.post('/api/finance/sync', authMiddleware(), async (req: Request, res: Response) => {
  try {
    const requestedCenterId = String(req.body?.centerId || '').trim();
    // auto: μία φορά την ημέρα, τελευταίο 6μηνο — manual: 30ετία από το κουμπί «Ανανέωση»
    const mode = String(req.body?.mode || 'manual') === 'auto' ? 'auto' : 'manual';
    const today = new Date().toISOString().slice(0, 10);
    const AUTO_SYNC_KEY = 'FINANCE_AUTO_SYNC_DATE';

    if (mode === 'auto') {
      const lastAutoSync = await dbService.getSetting(AUTO_SYNC_KEY);

      // Επιτυχημένος συγχρονισμός → μία φορά την ημέρα.
      // Αποτυχημένη προσπάθεια → επανάληψη μόνο μετά από AUTO_SYNC_RETRY_MS.
      let skip = lastAutoSync === today;
      if (!skip && lastAutoSync?.startsWith('fail:')) {
        const attemptedAt = new Date(lastAutoSync.slice(5));
        if (!Number.isNaN(attemptedAt.getTime())) {
          skip = Date.now() - attemptedAt.getTime() < AUTO_SYNC_RETRY_MS;
        }
      }

      if (skip) {
        res.json({
          skipped: true,
          mode,
          lastSyncAt: lastAutoSync,
          monthsBack: AUTO_SYNC_MONTHS,
          message:
            lastAutoSync === today
              ? 'Ο αυτόματος συγχρονισμός έχει ήδη εκτελεστεί σήμερα'
              : 'Έγινε πρόσφατη προσπάθεια συγχρονισμού — δοκιμάστε ξανά σε λίγο',
          results: [],
        });
        return;
      }
    }

    const centers = await dbService.listReferenceCenters();

    const targets = requestedCenterId
      ? centers.filter(center => center.id === requestedCenterId)
      : centers.filter(center => isDocumentsApiConfigured(center));

    if (targets.length === 0) {
      res.status(422).json({
        error: requestedCenterId
          ? 'Το κέντρο δεν βρέθηκε ή δεν έχει ρυθμισμένο Documents API'
          : 'Δεν υπάρχει ρυθμισμένο κέντρο για συγχρονισμό παραστατικών',
        code: 'DOCUMENTS_NOT_CONFIGURED',
      });
      return;
    }

    const monthsBack = mode === 'auto' ? AUTO_SYNC_MONTHS : MANUAL_SYNC_MONTHS;
    // Ο αυτόματος συγχρονισμός δεν πρέπει να «κολλάει» την πρώτη επίσκεψη
    const timeoutMs = mode === 'auto' ? 10_000 : undefined;

    const results: any[] = [];
    for (const center of targets) {
      try {
        results.push(
          await syncCenterDocuments(center.id, {
            monthsBack,
            timeoutMs,
            userId: req.user!.authUserId || req.user!.uid,
          })
        );
      } catch (err: any) {
        results.push({
          centerId: center.id,
          centerName: center.name,
          from: '',
          to: '',
          fetched: 0,
          created: 0,
          updated: 0,
          skipped: 0,
          errors: [],
          error: err?.message || String(err),
          errorCode: err?.code,
        });
      }
    }

    /** Αν όλα τα κέντρα απέτυχαν με 5xx/δίχως ρύθμιση, ενημερώνουμε αναλόγως */
    const allFailedWith = (codes: string[]) =>
      results.length > 0 &&
      results.every(result => result.error) &&
      results.every(result => codes.includes(String(result.errorCode || '')));

    const failed = results.filter(result => result.error);
    if (failed.length === results.length) {
      const error = failed[0].error || 'Ο συγχρονισμός απέτυχε';
      // Καταγράφουμε την αποτυχημένη προσπάθεια (cooldown) ώστε να μην
      // επαναλαμβάνεται σε κάθε άνοιγμα, αλλά να ξαναδοκιμάζει αργότερα.
      if (mode === 'auto') {
        try {
          await dbService.setSetting(AUTO_SYNC_KEY, `fail:${new Date().toISOString()}`);
        } catch (err: any) {
          console.warn('Finance auto sync marker save failed:', err?.message || err);
        }
      }

      const providerDown = allFailedWith(['HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'PROVIDER_ERROR']);
      const notConfigured =
        failed[0].errorCode === 'DOCUMENTS_NOT_CONFIGURED' ||
        failed[0].errorCode === 'CENTER_NOT_FOUND' ||
        failed[0].errorCode === 'NOT_CONFIGURED';

      res.status(providerDown ? 502 : notConfigured ? 422 : error.includes('δεν βρέθηκε') ? 404 : 502).json({
        error,
        code: providerDown
          ? 'PROVIDER_UNAVAILABLE'
          : notConfigured
          ? 'DOCUMENTS_NOT_CONFIGURED'
          : 'DOCUMENTS_SYNC_FAILED',
        providerDown,
        results,
      });
      return;
    }

    const summary = results
      .map(result =>
        result.error
          ? `${result.centerName}: ${result.error}`
          : `${result.centerName}: ${result.fetched} παραστατικά (${result.created} νέα, ${result.updated} ενημερώσεις)`
      )
      .join(' · ');

    // Επιτυχημένος αυτόματος συγχρονισμός → κανένας νέος συγχρονισμός σήμερα.
    if (mode === 'auto') {
      try {
        await dbService.setSetting(AUTO_SYNC_KEY, today);
      } catch (err: any) {
        console.warn('Finance auto sync date save failed:', err?.message || err);
      }
    }

    res.json({
      message: `Συγχρονισμός: ${summary}`,
      results,
      mode,
      monthsBack,
      skipped: false,
      lastSyncAt: mode === 'auto' ? today : undefined,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// Admin — Τιμολόγηση μονάδων υγείας & κλειδιά Viva πλατφόρμας
// ============================================================

/** GET /api/admin/billing/services — κατάλογος χρεώσιμων υπηρεσιών */
app.get('/api/admin/billing/services', authMiddleware(), requireRole('admin'), async (_req: Request, res: Response) => {
  try {
    res.json({ services: await listBillingServices() });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/billing/services', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const service = await createBillingService({
      code: String(req.body?.code || ''),
      name: String(req.body?.name || ''),
      description: req.body?.description ? String(req.body.description) : undefined,
      price: Number(req.body?.price),
      active: req.body?.active !== false,
    });
    res.status(201).json({ service });
  } catch (error: any) {
    const message = error?.message || 'Αποτυχία δημιουργίας υπηρεσίας';
    res.status(error?.code === '23505' ? 409 : 400).json({
      error: error?.code === '23505' ? 'Υπάρχει ήδη υπηρεσία με αυτόν τον κωδικό' : message,
    });
  }
});

app.put('/api/admin/billing/services/:id', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const service = await updateBillingService(req.params.id, {
      code: req.body?.code !== undefined ? String(req.body.code) : undefined,
      name: req.body?.name !== undefined ? String(req.body.name) : undefined,
      description: req.body?.description !== undefined ? String(req.body.description) : undefined,
      price: req.body?.price !== undefined ? Number(req.body.price) : undefined,
      active: req.body?.active !== undefined ? Boolean(req.body.active) : undefined,
    });
    if (!service) {
      res.status(404).json({ error: 'Η υπηρεσία δεν βρέθηκε' });
      return;
    }
    res.json({ service });
  } catch (error: any) {
    res.status(error?.code === '23505' ? 409 : 400).json({
      error: error?.code === '23505' ? 'Υπάρχει ήδη υπηρεσία με αυτόν τον κωδικό' : error?.message || 'Αποτυχία ενημέρωσης',
    });
  }
});

app.delete('/api/admin/billing/services/:id', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const removed = await deleteBillingService(req.params.id);
    if (!removed) {
      res.status(404).json({ error: 'Η υπηρεσία δεν βρέθηκε' });
      return;
    }
    res.json({ message: 'Η υπηρεσία διαγράφηκε' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** GET /api/admin/billing/units — μονάδες υγείας με τη ρύθμιση χρέωσής τους */
app.get('/api/admin/billing/units', authMiddleware(), requireRole('admin'), async (_req: Request, res: Response) => {
  try {
    const [units, billings] = await Promise.all([listHealthUnits(), listUnitBillings()]);
    const byUnit = new Map(billings.map(billing => [billing.unitId, billing]));
    res.json({
      units: units.map(unit => ({
        ...unit,
        billing:
          byUnit.get(unit.id) || {
            unitId: unit.id,
            unitCode: unit.code,
            unitName: unit.name,
            billingMode: 'none',
            percentageRate: 0.03,
            serviceIds: [],
          },
      })),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** PUT /api/admin/billing/units/:unitId — αποθήκευση τρόπου χρέωσης μονάδας */
app.put('/api/admin/billing/units/:unitId', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const billing = await saveUnitBilling(req.params.unitId, {
      billingMode: req.body?.billingMode,
      contractStartDate: req.body?.contractStartDate ?? null,
      percentageRate: req.body?.percentageRate,
      serviceIds: Array.isArray(req.body?.serviceIds) ? req.body.serviceIds.map(String) : [],
    });
    res.json({ billing });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Αποτυχία αποθήκευσης' });
  }
});

/** GET /api/admin/billing/invoices — ιστορικό τιμολογίων */
app.get('/api/admin/billing/invoices', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const unitId = String(req.query.unitId || '').trim() || undefined;
    const period = String(req.query.period || '').trim() || undefined;
    if (period && !isValidPeriod(period)) {
      res.status(400).json({ error: 'Μη έγκυρη περίοδος (YYYY-MM)' });
      return;
    }
    res.json({ invoices: await listBillingInvoices({ unitId, period }) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** GET /api/admin/billing/invoices/:id — τιμολόγιο με πλήρη ανάλυση (για εκτύπωση) */
app.get('/api/admin/billing/invoices/:id', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const invoice = await getBillingInvoiceById(req.params.id);
    if (!invoice) {
      res.status(404).json({ error: 'Το τιμολόγιο δεν βρέθηκε' });
      return;
    }
    res.json({ invoice });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** POST /api/admin/billing/invoices/generate — χειροκίνητη δημιουργία τιμολογίων περιόδου */
app.post('/api/admin/billing/invoices/generate', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const period = String(req.body?.period || '').trim() || previousPeriod();
    if (!isValidPeriod(period)) {
      res.status(400).json({ error: 'Μη έγκυρη περίοδος (YYYY-MM)' });
      return;
    }
    const unitId = String(req.body?.unitId || '').trim() || undefined;
    const result = await generateMonthlyInvoices({ period, unitId });
    res.json({
      ...result,
      message:
        result.created.length > 0
          ? `Δημιουργήθηκαν ${result.created.length} τιμολόγιο(α) για ${period}`
          : `Δεν δημιουργήθηκε νέο τιμολόγιο για ${period}`,
    });
  } catch (error: any) {
    res.status(400).json({ error: error?.message || 'Αποτυχία τιμολόγησης' });
  }
});

const VIVA_SETTING_FIELDS: Array<{
  field: 'environment' | 'merchantId' | 'clientId' | 'sourceCode';
  key: string;
  boot: string;
}> = [
  { field: 'environment', key: 'VIVA_ENVIRONMENT', boot: BOOT_VIVA_ENVIRONMENT },
  { field: 'merchantId', key: 'VIVA_MERCHANT_ID', boot: BOOT_VIVA_MERCHANT_ID },
  { field: 'clientId', key: 'VIVA_CLIENT_ID', boot: BOOT_VIVA_CLIENT_ID },
  { field: 'sourceCode', key: 'VIVA_SOURCE_CODE', boot: BOOT_VIVA_SOURCE_CODE },
];

async function readPlatformVivaSettings() {
  const config = getGlobalVivaConfig();
  const [apiKeyDb, clientSecretDb] = await Promise.all([
    dbService.getSetting('VIVA_API_KEY'),
    dbService.getSetting('VIVA_CLIENT_SECRET'),
  ]);
  return {
    environment: config.environment,
    merchantId: config.merchantId,
    clientId: config.clientId,
    sourceCode: config.sourceCode,
    hasApiKey: Boolean(config.apiKey),
    hasClientSecret: Boolean(config.clientSecret),
    apiKeyMasked: config.apiKey ? `${config.apiKey.slice(0, 4)}••••${config.apiKey.slice(-4)}` : '',
    apiKeySource: apiKeyDb ? 'database' : config.apiKey ? 'env' : 'none',
    clientSecretSource: clientSecretDb ? 'database' : config.clientSecret ? 'env' : 'none',
  };
}

/** GET /api/admin/viva/config — κλειδιά Viva της πλατφόρμας (χωρίς αποκάλυψη secrets) */
app.get('/api/admin/viva/config', authMiddleware(), requireRole('admin'), async (_req: Request, res: Response) => {
  try {
    res.json(await readPlatformVivaSettings());
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/** PUT /api/admin/viva/config — αποθήκευση κλειδιών Viva πλατφόρμας */
app.put('/api/admin/viva/config', authMiddleware(), requireRole('admin'), async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    for (const item of VIVA_SETTING_FIELDS) {
      if (body[item.field] === undefined) continue;
      let value = String(body[item.field] ?? '').trim();
      if (item.field === 'environment') {
        value = value.toLowerCase();
        if (value !== '' && value !== 'demo' && value !== 'live') {
          res.status(400).json({ error: 'Μη έγκυρο περιβάλλον Viva (demo / live)' });
          return;
        }
      }
      if (value === '') {
        await dbService.deleteSetting(item.key);
        process.env[item.key] = item.boot;
      } else {
        await dbService.setSetting(item.key, value);
        process.env[item.key] = value;
      }
    }

    const apiKeyInput = body.apiKey !== undefined ? String(body.apiKey).trim() : '';
    if (apiKeyInput) {
      await dbService.setSetting('VIVA_API_KEY', apiKeyInput);
      process.env.VIVA_API_KEY = apiKeyInput;
    } else if (body.clearApiKey === true) {
      await dbService.deleteSetting('VIVA_API_KEY');
      process.env.VIVA_API_KEY = BOOT_VIVA_API_KEY;
    }

    const secretInput = body.clientSecret !== undefined ? String(body.clientSecret).trim() : '';
    if (secretInput) {
      await dbService.setSetting('VIVA_CLIENT_SECRET', secretInput);
      process.env.VIVA_CLIENT_SECRET = secretInput;
    } else if (body.clearClientSecret === true) {
      await dbService.deleteSetting('VIVA_CLIENT_SECRET');
      process.env.VIVA_CLIENT_SECRET = BOOT_VIVA_CLIENT_SECRET;
    }

    res.json({ message: 'Τα κλειδιά Viva αποθηκεύτηκαν', ...(await readPlatformVivaSettings()) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Error handling middleware
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    error: 'Εσωτερικό σφάλμα διακομιστή',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

export default app;
