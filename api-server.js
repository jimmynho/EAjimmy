/**
 * API backend — Eaji
 * -----------------------------------------------------------------
 * Relie les modules déjà écrits (rate-engine, payment-provider-router,
 * admin-commission-engine) au schéma de données (schema.sql) via une
 * API REST Express.
 *
 * NOTE : les appels `db.query(...)` sont des espaces réservés — à
 * brancher sur un vrai client PostgreSQL (ex: `pg`) pointant vers les
 * tables de schema.sql. Ce fichier définit le contrat des routes et
 * la logique métier, pas la connexion base de données elle-même.
 */

const express = require('express');
const { install: installRealIp, blockKey } = require('./real-ip');
installRealIp(express); // req.ip = vraie adresse du visiteur, jamais celle d'un relais (real-ip.js)
const cors = require('cors');
const bcrypt = require('bcrypt');
const crypto = require('crypto');

const { calculateEligibility, calculateMonthlyPayout } = require('./rate-engine');
const { isSupportedCurrency, isKnownCurrency, convertFromUSD, payoutInCurrency, openingCommissionInCurrency, currencyCatalog } = require('./currencies');
const { resolvePaymentProvider, PROVIDER } = require('./payment-provider-router');
const { calculateOpeningCommission, calculateWithdrawalCommission, buildCommissionRecord } = require('./admin-commission-engine');
const { validateFileSize, isLiveEligible, LIVE_SUBSCRIBER_THRESHOLD } = require('./content-limits');
const { STORAGE_CONNECTED, buildStorageKey, createUploadUrl, createDownloadUrl, uploadThroughServer, tryEnableBrowserUploads, deleteCreatorFiles } = require('./storage');
const { deleteCreatorAccount } = require('./account-deletion');
const projetsRoutes = require('./projets-routes');
const promoRoutes = require('./promo-routes');
const moneyRoutes = require('./monetization-routes');
const liveRoutes = require('./live-routes');
const supportRoutes = require('./support-routes');
const downloadRoutes = require('./download-routes'); // téléchargements marqués « Eaji » + nom de l'auteur
const securityRoutes = require('./security-routes');
const extrasRoutes = require('./extras-routes');
const chatRoutes = require('./chat-routes');
const kycRoutes = require('./kyc-routes');
const pushRoutes = require('./push-routes');
const fcmRoutes = require('./fcm-routes'); // application Android native (Firebase)
const watchRoutes = require('./watch-routes');
const statusRoutes = require('./status-routes');
const engageRoutes = require('./engage-routes');
const cyclesRoutes = require('./cycles-routes');
const advertiseRoutes = require('./advertise-routes');
const musicRoutes = require('./music-routes');
// Date de naissance, nouveau mot de passe automatique, « Mes connexions » (access-routes.js).
const accessRoutes = require('./access-routes');
// Pages publiques pour Google et les aperçus de liens : /p/:id, /u/:id, /decouvrir, /sitemap.xml (public-pages-routes.js).
const publicPages = require('./public-pages-routes');
// Image d'aperçu des vidéos tirée par le serveur (ffmpeg) pour les liens partagés (video-thumbs.js).
const videoThumbs = require('./video-thumbs');
const backupRoutes = require('./backup-routes');
const adminAuth = require('./admin-auth-routes');
// Agent Eaji : sécurité, aide aux utilisateurs, modération, montage IA (agent-routes.js).
const agentRoutes = require('./agent-routes');
// Code secret (portefeuille, groupes protégés) et contacts du téléphone (pin-routes.js).
const pinRoutes = require('./pin-routes');
const firebaseRoutes = require('./firebase-routes');
const empreinteRoutes = require('./empreinte-routes'); // empreinte du téléphone : connexion et code secret
const appelsRoutes = require('./appels-routes'); // appels : reconnexion automatique, ajouter une personne
const videoLegere = require('./video-legere'); // vidéos légères pour les données mobiles
const connexionGardee = require('./connexion-gardee'); // une mise à jour ne déconnecte plus personne
const accountClose = require('./account-close-routes');
const whatsapp = require('./whatsapp');
const creatorTools = require('./creator-tools-routes');
const { ZONES, MONETIZED_COUNTRIES, isKnownCountry, zoneOf, isMonetizedCreator, monetizationReason } = require('./world-countries');
const { SALE_PRICE_MIN, SALE_PRICE_MAX, VIDEO_TYPES, MAX_VIDEO_SECONDS, round2 } = require('./monetization');

const app = express();
// Railway et Render placent des relais devant le serveur : la vraie adresse du visiteur est calculée par real-ip.js.
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Seules les pages d'Eaji (eaji.org…) peuvent parler à l'API depuis un navigateur. Avant, n'importe quelle page
// le pouvait : une COPIE du fichier HTML (ouverte depuis le téléphone ou mise sur un faux site, envoyée par email)
// fonctionnait comme la vraie et récupérait le mot de passe et le code tapés par la victime.
// Autres adresses autorisées : variable CORS_EXTRA_ORIGINS (séparées par des virgules).
const ALLOWED_ORIGINS = new Set(['https://eaji.org', 'https://www.eaji.org', 'https://jimmynho.github.io', 'https://ongdlesvolontaires.eaji.org',
  'https://api.eaji.org', 'https://secours.eaji.org', 'https://eajimmy-production.up.railway.app', 'https://eajimmy.onrender.com']);
for (const o of [process.env.PUBLIC_SITE_URL, ...String(process.env.CORS_EXTRA_ORIGINS || '').split(','), ...String(process.env.WEBAUTHN_EXTRA_ORIGINS || '').split(',')]) {
  try { if (o && o.trim()) ALLOWED_ORIGINS.add(new URL(o.trim()).origin); } catch (e) { /* adresse invalide ignorée */ }
}
// Les retours des services de paiement (CinetPay, pawaPay) viennent de leurs propres sites : toujours acceptés.
const OPEN_PATHS = /^\/api\/(cinetpay\/|payments\/callback\/)/;
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || ALLOWED_ORIGINS.has(origin) || !req.path.startsWith('/api/') || OPEN_PATHS.test(req.path)) return next();
  res.status(403).json({ error: 'Cette page n\'est pas une page officielle d\'Eaji. Ouvre https://eaji.org.' });
});
app.use(cors({ origin: true, maxAge: 7200 })); // renvoie l'adresse de la page (déjà vérifiée juste au-dessus) ; autorisation gardée 2 h par le téléphone (moins de demandes)
app.use(require('./compression')); // réponses compressées : moins de mégas
const jsonSmall = express.json({ limit: '200kb' });
// Domaines experts d'Eajimmy AI : photos jointes, lues plus loin avec une limite plus grande.
app.use((req, res, next) => (req.path === '/api/agent/expert' || req.path === '/api/safety/nudite' ? next() : jsonSmall(req, res, next)));
// La connexion d'un téléphone est gardée, même après une mise à jour du serveur ou sur le serveur de secours.
app.use((req, res, next) => connexions.middleware(req, res, next).catch(next));
// « Répondre » depuis la notification du téléphone (application Android), sans ouvrir Eaji : devient une demande normale de ce compte.
app.use((req, res, next) => fcm.nativeReply(req, res, next).catch(next));
// Liens inconnus bloqués dans tout ce que publient les utilisateurs (anti-virus, anti-arnaque) :
// seuls les liens d'Eaji passent, et WhatsApp / Telegram pour les comptes Entreprise.
app.use(engageRoutes.linkGuard({ db: () => db, verifySessionToken }));
// Anti-phishing : messages qui demandent un mot de passe, un code ou un code PIN, ou qui imitent l'équipe Eaji.
app.use(engageRoutes.phishGuard({ db: () => db, verifySessionToken, onBlocked: (info) => (agentRef ? agentRef.phishing(info) : null) }));
// Appareil (identifiant aléatoire du téléphone) et réseau, chiffrés : servent à repérer les fausses vues.
app.use(cyclesRoutes.deviceTracker({ db: () => db, verifySessionToken }));
// Agent Eaji : bloque les sources de piratage (adresses / appareils) ; seul un administrateur peut débloquer.
let agentGuard = null, agentRef = null;
app.use((req, res, next) => (agentGuard ? Promise.resolve(agentGuard(req, res, next)).catch(() => next()) : next()));
// En-têtes de sécurité de base.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// Limiteur simple en mémoire : bloque les tentatives répétées (mots de passe, codes, inscriptions).
const rateBuckets = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  rateBuckets.set(key, hits);
  return hits.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of rateBuckets) if (!v.some((t) => now - t < 60 * 60 * 1000)) rateBuckets.delete(k); }, 10 * 60 * 1000).unref();
// keyFn : par défaut l'adresse IP. Attention : en RDC, les opérateurs mobiles mettent souvent des milliers
// d'abonnés derrière la même adresse IP ; les limites par IP restent donc larges, et la vraie protection
// contre le piratage se fait par compte (blocage après 8 mauvais mots de passe, 5 essais par code).
function rateLimit(name, max, windowMs, message, keyFn) {
  return (req, res, next) => {
    if (tooMany(`${name}:${keyFn ? keyFn(req) : req.ip}`, max, windowMs)) {
      return res.status(429).json({ error: message || 'Petite pause pour protéger ton compte : réessaie dans quelques minutes.' });
    }
    next();
  };
}

// Inscription, code et mot de passe oublié : la limite se compte par téléphone (identifiant envoyé par l'application). Celle de
// l'adresse (perAddress) est beaucoup plus large : les clients d'un même opérateur ne se bloquent plus entre eux.
function rateLimitPhone(name, max, windowMs, message, perAddress = max * 20) {
  const phone = rateLimit(`${name}-tel`, max, windowMs, message, (req) => req.deviceKey || `ip:${req.ip}`), ip = rateLimit(name, perAddress, windowMs, message);
  return (req, res, next) => phone(req, res, () => ip(req, res, next));
}

// Filet de sécurité : une erreur dans une route (base de données, etc.) renvoie un message
// propre au lieu de faire planter tout le serveur.
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  const original = app[method].bind(app);
  app[method] = (path, ...handlers) => {
    if (handlers.length === 0) return original(path); // app.get('réglage') d'Express
    return original(path, ...handlers.map((h) =>
      typeof h === 'function' && h.length < 4
        ? (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)
        : h
    ));
  };
}

const { Pool } = require('pg');

// db : connexion réelle à PostgreSQL via la variable d'environnement DATABASE_URL
// (fournie automatiquement par Railway une fois la base de données ajoutée au projet).
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('railway') ? { rejectUnauthorized: false } : false,
});
// Serveur principal + serveur de secours : un seul fait les tâches automatiques (leader.js).
const leader = require('./leader');
leader.start({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL?.includes('railway') ? { rejectUnauthorized: false } : false });

// Mises à jour de la base appliquées automatiquement au démarrage du serveur.
// Chacune est sans risque si elle a déjà été faite (IF NOT EXISTS).
// Aucun argent ne doit être annoncé comme encaissé ou versé tant qu'un vrai prestataire de
// paiement (mobile money / Stripe) n'est pas branché. Mettre PAYMENTS_ENABLED=true sur Railway
// seulement à ce moment-là.
const PAYMENTS_ENABLED = process.env.PAYMENTS_ENABLED === 'true';
const PAYMENTS_DISABLED_MESSAGE =
  "Les paiements en ligne ne sont pas encore activés. Ils le seront dès l'ouverture du compte de paiement (mobile money / Stripe).";
function requirePayments(req, res, next) {
  if (!PAYMENTS_ENABLED) return res.status(503).json({ error: PAYMENTS_DISABLED_MESSAGE });
  next();
}

async function runStartupMigrations() {
  // Base de données toute neuve (nouvel hébergeur) : les tables de départ sont créées toutes seules
  // (schema.sql puis delta-mise-a-jour.sql), avant les mises à jour ci-dessous. Jamais sur une base déjà remplie.
  try {
    const has = (await pool.query("SELECT to_regclass('public.creators') AS t")).rows[0].t;
    if (!has) {
      const fs = require('fs'), path = require('path');
      for (const f of ['schema.sql', 'delta-mise-a-jour.sql']) {
        // Une instruction à la fois, en plusieurs tours : une table qui dépend d'une autre pas encore créée
        // est simplement refaite au tour suivant.
        let todo = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/--[^\n]*/g, '')
          .split(';').map((x) => x.trim()).filter(Boolean);
        for (let round = 0; todo.length && round < 6; round++) {
          const left = [];
          for (const sql of todo) { try { await pool.query(sql); } catch (e) { left.push(sql); } }
          if (left.length === todo.length) break;
          todo = left;
        }
      }
      console.log('[Eaji] Base neuve : tables de départ créées.');
    }
  } catch (e) { console.error('[Eaji] Création des tables de départ impossible :', e.message); }
  const steps = [
    // Compteur de vues par contenu : nécessaire à la règle « 1 000 vues ».
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0',
    // Publications texte (sans photo ni vidéo) : fond choisi par l'auteur (couleur, dégradé ou papier peint).
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS text_bg TEXT',
    // Image d'aperçu pour les liens partagés (Facebook, WhatsApp…) : une image de la vidéo, de la photo ou du texte.
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS thumb_key TEXT',
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS thumb_w INTEGER',
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS thumb_h INTEGER',
    // Comptes bloqués par un créateur (ne peuvent plus le suivre, lui écrire ni commenter).
    `CREATE TABLE IF NOT EXISTS blocks (
       blocker_id UUID NOT NULL REFERENCES creators(id),
       blocked_id UUID NOT NULL REFERENCES creators(id),
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (blocker_id, blocked_id)
     )`,
    // Messages vocaux : fichier audio rattaché à un message privé.
    'ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS audio_key TEXT',
    // Appels audio/vidéo : la mise en relation des deux téléphones passe par ici.
    `CREATE TABLE IF NOT EXISTS calls (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       caller_id UUID NOT NULL REFERENCES creators(id),
       callee_id UUID NOT NULL REFERENCES creators(id),
       kind TEXT NOT NULL CHECK (kind IN ('audio', 'video')),
       offer_sdp TEXT NOT NULL,
       answer_sdp TEXT,
       status TEXT NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing', 'accepted', 'rejected', 'ended', 'missed')),
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // Sécurité : version de session et nombre d'essais par code.
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0',
    // Inscription possible avec le seul numéro de téléphone (l'email devient facultatif).
    'ALTER TABLE creators ALTER COLUMN email DROP NOT NULL',
    // Ville (obligatoire à l'inscription) : regroupe les comptes par pays et par ville.
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS city TEXT',
    // Première connexion réussie (code validé) : un compte jamais confirmé peut être repris par une nouvelle inscription.
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS first_login_at TIMESTAMPTZ',
    `UPDATE creators c SET first_login_at = c.created_at WHERE c.first_login_at IS NULL
       AND EXISTS (SELECT 1 FROM account_verifications v WHERE v.creator_id = c.id AND v.verified = TRUE)`,
    // Publications « à vérifier » : la détection de nudité n'a pas pu tourner sur le téléphone.
    'ALTER TABLE content_items DROP CONSTRAINT IF EXISTS content_items_status_check',
    "ALTER TABLE content_items ADD CONSTRAINT content_items_status_check CHECK (status IN ('actif', 'retire', 'en_revue'))",
    'CREATE INDEX IF NOT EXISTS dm_unread_idx ON direct_messages (recipient_id) WHERE read_at IS NULL',
    'CREATE INDEX IF NOT EXISTS creators_country_city_idx ON creators (country_code, lower(city))',
    `CREATE TABLE IF NOT EXISTS admin_broadcasts (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       admin_id UUID,
       scope TEXT NOT NULL,
       country_code TEXT,
       city TEXT,
       title TEXT NOT NULL,
       text TEXT NOT NULL,
       recipients INTEGER NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    // Vues : une seule par personne, par publication et par jour (sert aussi aux « vues du mois »).
    `CREATE TABLE IF NOT EXISTS content_view_log (
       content_id UUID NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
       creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
       viewer_key TEXT NOT NULL,
       day DATE NOT NULL DEFAULT CURRENT_DATE,
       PRIMARY KEY (content_id, viewer_key, day))`,
    'CREATE INDEX IF NOT EXISTS content_view_log_creator_day ON content_view_log (creator_id, day)',
    'ALTER TABLE account_verifications ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0',
    // Tous les pays du monde : zones Afrique, Caraïbes, Amérique, Asie, Europe, Océanie.
    // L'ancienne zone « Europe centrale » est regroupée dans « Europe ».
    'ALTER TABLE creators DROP CONSTRAINT IF EXISTS creators_zone_check',
    "UPDATE creators SET zone = 'europe' WHERE zone = 'europe_centrale'",
    `ALTER TABLE creators ADD CONSTRAINT creators_zone_check CHECK (zone IN
       ('afrique', 'caraibes', 'amerique', 'asie', 'europe', 'oceanie'))`,
    // Argent : paiements, premium, vidéos payantes, ventes, publicité, portefeuille (monetization-routes.js).
    ...moneyRoutes.MIGRATIONS,
    // Format d'origine des vidéos (largeur × hauteur) : le fil les montre sans les rétrécir ni les couper.
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS media_width INTEGER',
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS media_height INTEGER',
    // Éditeur : « utiliser ce son » d'une autre publication (le son d'origine est crédité).
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS sound_content_id UUID REFERENCES content_items(id) ON DELETE SET NULL',
    // Messagerie : en ligne, messages modifiés / supprimés, appels manqués, appel qui sonne.
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ',
    'ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ',
    'ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ',
    'ALTER TABLE calls ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ',
    'ALTER TABLE calls ADD COLUMN IF NOT EXISTS callee_seen BOOLEAN NOT NULL DEFAULT FALSE',
    // Journal des appels (durée) et échange des chemins réseau pendant l'appel (son dans les deux sens).
    'ALTER TABLE calls ADD COLUMN IF NOT EXISTS answered_at TIMESTAMPTZ',
    'ALTER TABLE calls ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ',
    "ALTER TABLE calls ADD COLUMN IF NOT EXISTS caller_ice JSONB NOT NULL DEFAULT '[]'::jsonb",
    "ALTER TABLE calls ADD COLUMN IF NOT EXISTS callee_ice JSONB NOT NULL DEFAULT '[]'::jsonb",
    // Arrière-plans virtuels (nature, maison, voitures, bureau…) ajoutés par l'administrateur principal.
    `CREATE TABLE IF NOT EXISTS backgrounds (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       name TEXT NOT NULL,
       category TEXT NOT NULL CHECK (category IN ('nature', 'maison', 'voiture', 'bureau', 'ville', 'autre')),
       mime_type TEXT NOT NULL,
       image BYTEA NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    // Centre de sécurité : activités suspectes, tentatives de piratage (security-routes.js).
    ...securityRoutes.MIGRATIONS,
    // « Contacter l'équipe Eaji » (support-routes.js).
    ...supportRoutes.MIGRATIONS,
    // Direct : spectateurs connectés et fil du live (live-routes.js).
    ...liveRoutes.MIGRATIONS,
    // Rémunération mensuelle, mot de passe oublié, notifications (extras-routes.js).
    ...extrasRoutes.MIGRATIONS,
    // Messagerie : fichiers, groupes, appels de groupe (chat-routes.js).
    ...chatRoutes.MIGRATIONS,
    // Vérification d'identité avant retrait (kyc-routes.js).
    ...kycRoutes.MIGRATIONS,
    // Notifications sur l'appareil, même écran verrouillé (push-routes.js).
    ...pushRoutes.MIGRATIONS,
    ...fcmRoutes.MIGRATIONS,
    // Statuts de l'onglet Messages (status-routes.js).
    ...statusRoutes.MIGRATIONS,
    ...require('./zando-routes').MIGRATIONS,
    ...projetsRoutes.MIGRATIONS,
    ...promoRoutes.MIGRATIONS,
    ...engageRoutes.MIGRATIONS,
    ...cyclesRoutes.MIGRATIONS,
    ...advertiseRoutes.MIGRATIONS,
    // Liens de parrainage et classement (parrainage-routes.js).
    ...require('./parrainage-routes').MIGRATIONS,
    ...musicRoutes.MIGRATIONS,
    ...accessRoutes.MIGRATIONS,
    // Connexion renforcée de l'administrateur principal (email, empreinte).
    ...adminAuth.MIGRATIONS,
    // Surveillance : mots sensibles, accès complet aux comptes, contenus IA (watch-routes.js).
    ...watchRoutes.MIGRATIONS,
    // Agent Eaji (agent-routes.js).
    ...agentRoutes.MIGRATIONS,
    // Code secret, groupes protégés, contacts du téléphone (pin-routes.js).
    ...pinRoutes.MIGRATIONS,
    ...empreinteRoutes.MIGRATIONS,
    ...appelsRoutes.MIGRATIONS,
    ...videoLegere.MIGRATIONS,
    ...firebaseRoutes.MIGRATIONS,
    ...accountClose.MIGRATIONS,
    // Poste d'un administrateur secondaire (ex. « Service client », « Modérateur »).
    'ALTER TABLE admins ADD COLUMN IF NOT EXISTS job_title TEXT',
    // Abonnés prévenus d'une nouvelle publication (une seule fois). Les publications d'avant sont marquées « déjà prévenues ».
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS followers_notified_at TIMESTAMPTZ DEFAULT now()',
    'ALTER TABLE content_items ALTER COLUMN followers_notified_at DROP DEFAULT',
    // Une même publication envoyée deux fois (réseau qui coupe, nouvel essai automatique) n'est enregistrée qu'une fois.
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS client_ref TEXT',
    'CREATE UNIQUE INDEX IF NOT EXISTS content_items_client_ref_idx ON content_items (creator_id, client_ref) WHERE client_ref IS NOT NULL',
    // Réponses aux commentaires (un seul niveau) et « J'aime » sur chaque commentaire.
    'ALTER TABLE content_comments ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES content_comments(id) ON DELETE CASCADE',
    'CREATE INDEX IF NOT EXISTS content_comments_parent_idx ON content_comments (parent_id)',
    // Publications à plusieurs fichiers (carrousel). Le premier fichier reste aussi dans content_items : rien ne change pour les autres.
    `CREATE TABLE IF NOT EXISTS content_media (
      content_id UUID NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
      position SMALLINT NOT NULL, storage_key TEXT NOT NULL, name TEXT, file_size_bytes BIGINT, duration_seconds INTEGER,
      width INTEGER, height INTEGER, thumb_key TEXT, dl_key TEXT, dl_mark TEXT,
      PRIMARY KEY (content_id, position))`,
    // Nombre d'abonnés : montré sur la page de chaque compte ; chacun peut encore le cacher.
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS subscriber_count_hidden BOOLEAN NOT NULL DEFAULT FALSE',
    // Choix de chacun dans son profil : liste de ses abonnés fermée, messages privés fermés, appels fermés (date = depuis quand).
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS followers_hidden BOOLEAN NOT NULL DEFAULT FALSE',
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS messages_off_at TIMESTAMPTZ',
    'ALTER TABLE creators ADD COLUMN IF NOT EXISTS calls_off_at TIMESTAMPTZ',
    // Choisi au moment de publier : cette publication peut être commentée ou pas.
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS comments_off BOOLEAN NOT NULL DEFAULT FALSE',
    // Commentaires avec une image, une animation ou un vocal.
    'ALTER TABLE content_comments ADD COLUMN IF NOT EXISTS media_type TEXT',
    'ALTER TABLE content_comments ADD COLUMN IF NOT EXISTS media_key TEXT',
    'ALTER TABLE content_comments ADD COLUMN IF NOT EXISTS media_seconds INTEGER',
    // Publications texte lues dans le fil : comptées à part, pour l'affichage seulement (elles n'entrent pas dans la rémunération).
    'ALTER TABLE content_items ADD COLUMN IF NOT EXISTS read_count INTEGER NOT NULL DEFAULT 0',
    `CREATE TABLE IF NOT EXISTS content_reads (
      content_id UUID NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
      viewer_key TEXT NOT NULL, day DATE NOT NULL DEFAULT CURRENT_DATE,
      PRIMARY KEY (content_id, viewer_key, day))`,
    // Téléchargements : fichier marqué « Eaji » + nom de l'auteur, gardé pour les téléchargements suivants.
    ...downloadRoutes.MIGRATIONS,
    // Annonces de l'administration : un message de « l'équipe Eaji » dans Messages (et une carte en haut du fil),
    // plus dans la cloche des notifications. Les annonces des 30 derniers jours arrivent aussi dans Messages.
    'ALTER TABLE support_messages ADD COLUMN IF NOT EXISTS broadcast_id UUID',
    // Annonce avec une vidéo (ou une image) envoyée par l'administration.
    'ALTER TABLE admin_broadcasts ADD COLUMN IF NOT EXISTS media_key TEXT',
    'ALTER TABLE admin_broadcasts ADD COLUMN IF NOT EXISTS media_type TEXT',
    "DELETE FROM notifications WHERE kind = 'annonce'",
    `INSERT INTO support_threads (creator_id, category, started_by, user_read_at)
     SELECT c.id, 'annonce', 'equipe', 'epoch' FROM creators c
     WHERE c.account_status = 'actif'
       AND NOT EXISTS (SELECT 1 FROM support_threads t WHERE t.creator_id = c.id AND t.category = 'annonce')
       AND EXISTS (SELECT 1 FROM admin_broadcasts b WHERE b.created_at > now() - interval '30 days'
                   AND (b.country_code IS NULL OR b.country_code = c.country_code)
                   AND (b.city IS NULL OR lower(trim(c.city)) = lower(b.city)))`,
    `INSERT INTO support_messages (thread_id, author, admin_id, text, created_at, broadcast_id)
     SELECT t.id, 'equipe', b.admin_id, b.title || E'\n\n' || b.text, b.created_at, b.id
     FROM admin_broadcasts b
     JOIN creators c ON c.account_status = 'actif' AND (b.country_code IS NULL OR b.country_code = c.country_code)
                    AND (b.city IS NULL OR lower(trim(c.city)) = lower(b.city))
     JOIN support_threads t ON t.creator_id = c.id AND t.category = 'annonce'
     WHERE b.created_at > now() - interval '30 days'
       AND NOT EXISTS (SELECT 1 FROM support_messages m WHERE m.thread_id = t.id AND m.broadcast_id = b.id)
     ORDER BY b.created_at`,
    `UPDATE support_threads t SET updated_at = GREATEST(t.updated_at, (SELECT MAX(m.created_at) FROM support_messages m WHERE m.thread_id = t.id))
     WHERE t.category = 'annonce'`,
    `CREATE TABLE IF NOT EXISTS comment_likes (
      comment_id UUID NOT NULL REFERENCES content_comments(id) ON DELETE CASCADE,
      creator_id UUID NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (comment_id, creator_id))`,
    // Tâches qu'on peut confier (liste aussi dans ADMIN_TASKS plus bas).
    'ALTER TABLE admin_permissions DROP CONSTRAINT IF EXISTS admin_permissions_permission_check',
    `ALTER TABLE admin_permissions ADD CONSTRAINT admin_permissions_permission_check CHECK (permission IN (
      'moderer_contenu', 'gerer_comptes_utilisateurs', 'repondre_signalements', 'verifier_identites', 'alertes_securite',
      'controle_fraude', 'envoyer_annonces', 'gerer_annonceurs', 'gerer_arriere_plans'))`,
  ];
  for (const sql of steps) {
    try { await pool.query(sql); }
    catch (e) { console.error('[Eaji] Mise à jour de la base ignorée :', e.message); }
  }
  // Appareils déconnectés à distance (« Mes connexions ») : refusés tout de suite.
  await sessions.loadRevoked();
  // Numéros enregistrés sans indicatif (0812…) ou avec un 0 après l'indicatif (+243 0812…) : remis au
  // format international (+243812…), pour que la connexion et la monétisation les reconnaissent.
  // Jamais si un autre compte a déjà ce numéro.
  try {
    const rows = (await pool.query("SELECT id, phone, country_code FROM creators WHERE phone !~ '^[+]' OR phone ~ '^[+][0-9]{1,3}0' OR phone ~ '^[+]([0-9]{3})\\1[0-9]{8}'")).rows;
    let fixed = 0;
    for (const r of rows) {
      const canon = extrasRoutes.normalizePhone(r.phone, r.country_code);
      if (!canon || canon === r.phone) continue;
      const u = await pool.query('UPDATE creators SET phone = $1 WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM creators WHERE phone = $1) RETURNING id', [canon, r.id]).catch(() => ({ rowCount: 0 }));
      fixed += u.rowCount || 0;
    }
    if (fixed) console.log(`[Eaji] ${fixed} numéro(s) remis au format international.`);
  } catch (e) { console.error('[Eaji] Numéros non vérifiés :', e.message); }
}
runStartupMigrations();
tryEnableBrowserUploads();

// (les notifications sont créées après la définition de db, voir plus bas)
const db = {
  // Retourne la première ligne du résultat (adapté à la plupart des requêtes de ce fichier,
  // qui attendent un seul enregistrement — un créateur, un admin, etc.).
  query: async (sql, params = []) => {
    const result = await pool.query(sql, params);
    return result.rows[0];
  },
  // Retourne toutes les lignes du résultat (pour les listes : fil de contenus, commentaires...).
  all: async (sql, params = []) => {
    const result = await pool.query(sql, params);
    return result.rows;
  },
};

// Notifications dans l'application (nouvel abonné, message, cadeau, paiement, live...).
// Chaque notification part aussi sur le téléphone (Web Push), même écran verrouillé.
const push = pushRoutes.create(db);
// Les mêmes notifications partent aussi vers l'application Android native (Firebase), si FIREBASE_SERVICE_ACCOUNT est réglé.
const fcm = fcmRoutes.create({ db, getSecret: () => SESSION_SECRET, signSessionToken: (...a) => signSessionToken(...a), tooMany: (...a) => tooMany(...a), pinPass: (me, sid) => pin.grant({ creatorId: me, sessionId: sid }).token });
push.setExtraSender(fcm.sendTo);
const baseNotify = extrasRoutes.makeNotifier(db, push.sendTo);
// Ce qui se passe dans « 👥 Groupes » (groupes et conversations avec les contacts du téléphone) reste dans Groupes :
// les notifications (cloche et téléphone) ne montrent ni le texte, ni le vocal, ni le fichier, ni qui l'a envoyé.
// Exception choisie par la personne elle-même (Messages → Groupes, groups_notif) : le nom et le message d'un contact sont montrés,
// pour lui répondre directement depuis la notification.
async function notify(creatorId, kind, text, link = null, opts = {}) {
  try {
    const l = String(link || '');
    if (kind === 'message' && l.startsWith('dm:')
      && await db.query('SELECT 1 FROM phone_contacts pc JOIN creators c ON c.id = pc.owner_id WHERE pc.owner_id = $1 AND pc.contact_id::text = $2 AND NOT c.groups_notif', [creatorId, l.slice(3)])) {
      return baseNotify(creatorId, kind, '👥 Nouveau message dans tes Groupes.', link, { ...opts, from: null, title: '👥 Eaji · Groupes', body: 'Nouveau message dans tes Groupes' });
    }
    if (l.startsWith('group:') && (kind === 'message' || kind === 'appel')) {
      const call = kind === 'appel';
      return baseNotify(creatorId, kind, call ? '📞 Appel vocal en cours dans un de tes groupes. Touche pour rejoindre.' : '👥 Nouveau message dans un de tes groupes.', link,
        { ...opts, from: null, title: '👥 Eaji · Groupes', body: call ? 'Appel vocal de groupe en cours' : 'Nouveau message dans un de tes groupes' });
    }
  } catch (e) { /* notification normale */ }
  return baseNotify(creatorId, kind, text, link, opts);
}
// Alertes sur le téléphone de l'administrateur (application Eaji Admin).
const notifyAdmins = (opts) => push.sendToAdmins(opts).catch(() => 0);
const security = securityRoutes.makeSecurity({ db, notify, notifyAdmins });
// « Mes connexions » : chaque connexion (appareil) a son identifiant, qu'on peut couper à distance.
const sessions = accessRoutes.create({ db });
const empreinte = empreinteRoutes.create({ db });

// Code secret de 5 chiffres : protège le portefeuille et les groupes (contrôles placés avant toutes les routes).
const pin = pinRoutes.register({ app, db, bcrypt, requireAuth, rateLimit, decodeSessionToken, notify, security,
  normalizePhone: extrasRoutes.normalizePhone, phoneTail: extrasRoutes.phoneTail, createDownloadUrl, isBlockedBetween,
  getSecret: () => SESSION_SECRET });

// Route de test simple : permet de vérifier que l'API répond, en ouvrant
// simplement ton domaine dans un navigateur.
// État du serveur : l'appli s'en sert pour savoir si ce serveur répond (et passer sur le secours sinon).
app.get('/api/health', async (req, res) => {
  const dbOk = await pool.query('SELECT 1').then(() => true, () => false);
  res.status(dbOk ? 200 : 503).set('Cache-Control', 'no-store')
    .json({ ok: dbOk, server: process.env.EAJI_SERVER_NAME || 'principal', jobs: leader.isLeader(), time: new Date().toISOString() });
});

app.get('/', (req, res) => {
  // Vérification Google Search Console : Google cherche la balise dans <head> de cette page d'accueil,
  // quelle que soit la façon dont il la demande. Seule une demande qui veut explicitement du JSON reçoit le JSON
  // (l'appli n'utilise pas cette adresse : elle vérifie le serveur avec /api/health).
  const accept = String(req.headers.accept || '');
  const wantsJson = /application\/json/.test(accept) && !/text\/html/.test(accept);
  if (process.env.GOOGLE_SITE_VERIFICATION && !wantsJson) {
    const code = String(process.env.GOOGLE_SITE_VERIFICATION).replace(/[^\w-]/g, '');
    return res.type('html').send(`<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Eaji</title>
<meta name="google-site-verification" content="${code}"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;background:#12141C;color:#F3F1EB;padding:24px;">
<p>Eaji API en ligne — ${new Date().toISOString()}</p><p><a style="color:#F0A63C" href="/decouvrir">Découvrir les publications d'Eaji</a></p></body></html>`);
  }
  res.json({ status: 'Eaji API en ligne', time: new Date().toISOString() });
});

// ==================== MIDDLEWARES ====================

// Identifie le visiteur s'il est connecté, sans l'exiger (fil public, profils publics...).
function optionalViewerId(req) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return null;
  try { return verifySessionToken(token); } catch { return null; }
}

// Vrai si l'un des deux a bloqué l'autre.
// Messages privés (ou appels) désactivés par la personne « to ». Seules les personnes qu'elle contacte elle-même ensuite peuvent
// lui répondre (un message envoyé à tous ses abonnés d'un coup ne compte pas). Zando et Entrepreneurs gardent leurs propres messages.
const MESSAGES_OFF = 'Ce compte ne reçoit pas de messages privés.', CALLS_OFF = "Ce compte ne reçoit pas d'appels.";
const unId = (v) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || '')) ? String(v) : null);
async function messagesClosed(from, to) {
  return Boolean(unId(to) && await db.query(
    `SELECT 1 FROM creators c WHERE c.id = $2::uuid AND c.messages_off_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM direct_messages m WHERE m.sender_id = c.id AND m.recipient_id = $1::uuid AND m.space IS NULL AND m.created_at > c.messages_off_at
         AND NOT EXISTS (SELECT 1 FROM business_broadcasts b WHERE b.creator_id = c.id AND b.text = m.text))`, [unId(from), unId(to)]));
}
async function callsClosed(from, to) {
  return Boolean(unId(to) && await db.query(
    `SELECT 1 FROM creators c WHERE c.id = $2::uuid AND c.calls_off_at IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM calls k WHERE k.caller_id = c.id AND k.callee_id = $1::uuid AND k.space IS NULL AND k.created_at > c.calls_off_at)`, [unId(from), unId(to)]));
}
async function isBlockedBetween(a, b) {
  if (!a || !b) return false;
  const row = await db.query(
    'SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2) OR (blocker_id = $2 AND blocked_id = $1)',
    [a, b]
  );
  return Boolean(row);
}

const VALID_ZONES = ZONES;
const VALID_CURRENCIES = ['USD', 'EUR', 'CDF'];

async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Authentification requise.' });
  let data;
  try {
    data = decodeSessionToken(token);
    if (data.typ === 'admin') throw new Error('Jeton administrateur.');
  } catch {
    return res.status(401).json({ code: 'session_finie', error: 'Session invalide ou expirée.' });
  }
  // Appareil déconnecté à distance par le propriétaire (« Mes connexions ») : l'appli s'y déconnecte.
  if (sessions.isRevoked(data.sid)) return res.status(401).json({ code: 'appareil_deconnecte', error: 'Ce compte a été déconnecté de cet appareil.' });
  // Compte supprimé, suspendu, ou mot de passe changé depuis : la session n'est plus valable.
  // (L'appareil coupé à distance est aussi vérifié dans la base : utile quand deux serveurs tournent.)
  const sid = /^[0-9a-f-]{36}$/i.test(String(data.sid || '')) ? data.sid : null;
  const c = await db.query(
    `SELECT account_status, session_version,
            ($2::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM user_sessions s WHERE s.id = $2::uuid AND s.revoked_at IS NOT NULL)) AS sid_revoked
     FROM creators WHERE id = $1`, [data.sub, sid]).then((r) => r || null, () => undefined);
  // La base ne répond pas (mise à jour, coupure) : on demande de réessayer. Avant, la personne était déconnectée.
  if (c === undefined) return res.status(503).set('Retry-After', '2').json({ code: 'occupe', error: 'Eaji est occupé. Réessaie dans un instant.' });
  if (c && c.sid_revoked) return res.status(401).json({ code: 'appareil_deconnecte', error: 'Ce compte a été déconnecté de cet appareil.' });
  if (!c || c.account_status !== 'actif' || Number(c.session_version || 0) !== Number(data.v || 0)) {
    return res.status(401).json({ code: 'session_finie', error: 'Session invalide ou expirée.' });
  }
  req.creatorId = data.sub;
  req.sessionId = data.sid || null;
  touchSeen(data.sub);
  sessions.touch(data.sid);
  next();
}

// « En ligne » : chaque action d'un compte connecté met à jour son dernier passage (au plus toutes les 20 s).
const SEEN_CACHE = new Map();
function touchSeen(id) {
  const now = Date.now();
  if (now - (SEEN_CACHE.get(id) || 0) < 20000) return;
  SEEN_CACHE.set(id, now);
  if (SEEN_CACHE.size > 50000) SEEN_CACHE.clear();
  db.query('UPDATE creators SET last_seen_at = now() WHERE id = $1', [id]).catch(() => {});
  parrainage.touch(id); // jours d'utilisation des personnes invitées
}
const ONLINE_SECONDS = 70;
const isOnline = (t) => Boolean(t && Date.now() - new Date(t).getTime() < ONLINE_SECONDS * 1000);

// Vérifie le jeton signé envoyé par le tableau de bord admin et renvoie
// l'id admin qu'il contient — jamais fait confiance à un en-tête non signé.
async function authenticateAdminToken(req) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) throw new Error('Authentification admin requise.');
  const data = decodeSessionToken(token); // lève une erreur si invalide/expiré
  if (data.typ !== 'admin') throw new Error('Authentification admin requise.');
  const adminId = data.sub;
  // Base de données occupée (redémarrage) : « réessaie », jamais une déconnexion.
  const admin = await db.query('SELECT * FROM admins WHERE id = $1', [adminId]).catch(() => { throw Object.assign(new Error('Eaji est occupé. Réessaie dans un instant.'), { status: 503 }); });
  if (!admin || admin.status !== 'actif') throw new Error('Administrateur inconnu ou suspendu.');
  // Mot de passe administrateur changé depuis : les anciennes connexions (même volées) ne marchent plus.
  if (Number(data.v || 0) !== Number(admin.token_version || 0)) throw new Error('Connexion expirée : reconnecte-toi.');
  return admin;
}

// N'importe quel administrateur actif (principal ou secondaire).
async function requireAdmin(req, res, next) {
  try { const admin = await authenticateAdminToken(req); req.adminId = admin.id; next(); }
  catch (e) { res.status(e.status || 401).json({ error: e.message }); }
}

async function requireAdminPrincipal(req, res, next) {
  try {
    const admin = await authenticateAdminToken(req);
    if (admin.role !== 'admin_principal') {
      return res.status(403).json({ error: "Seul l'administrateur principal peut effectuer cette action." });
    }
    req.adminId = admin.id;
    next();
  } catch (e) {
    res.status(e.status || 401).json({ error: e.message });
  }
}

// Laisse passer l'admin principal (accès total) ou un admin secondaire qui
// détient explicitement la permission demandée.
// Tâches que l'administrateur principal peut confier à un administrateur secondaire.
// Tout ce qui touche à l'argent (paiements, retraits, revenus, tarifs, rémunération, commissions), aux sauvegardes,
// aux administrateurs et à la lecture des messages privés reste RÉSERVÉ à l'administrateur principal.
const ADMIN_TASKS = [
  { key: 'moderer_contenu', label: 'Modération : retirer les contenus signalés, surveiller les mots interdits' },
  { key: 'repondre_signalements', label: 'Service client : répondre aux demandes d\'aide (Support)' },
  { key: 'gerer_comptes_utilisateurs', label: 'Comptes : voir, suspendre ou réactiver les utilisateurs, mots de passe oubliés' },
  { key: 'verifier_identites', label: 'Vérification des identités (pièces d\'identité des créateurs)' },
  { key: 'alertes_securite', label: 'Alertes sécurité : bloquer une adresse, déconnecter un compte piraté' },
  { key: 'controle_fraude', label: 'Contrôle : fausses vues et contenus copiés' },
  { key: 'envoyer_annonces', label: 'Annonces : envoyer un message à tous les utilisateurs' },
  { key: 'gerer_annonceurs', label: 'Annonceurs : demandes des entreprises (« Annoncer sur Eaji »)' },
  { key: 'gerer_arriere_plans', label: 'Arrière-plans des publications texte' },
];
const ADMIN_TASK_KEYS = ADMIN_TASKS.map((t) => t.key);
// permission : une tâche, ou une liste (il suffit d'en avoir UNE).
function requireAdminPermission(permission) {
  const list = Array.isArray(permission) ? permission : [permission];
  return async (req, res, next) => {
    try {
      const admin = await authenticateAdminToken(req);
      if (admin.role === 'admin_principal') { req.adminId = admin.id; return next(); }
      const granted = await db.query(
        'SELECT 1 FROM admin_permissions WHERE admin_id = $1 AND permission = ANY($2::text[])',
        [admin.id, list]
      );
      if (!granted) return res.status(403).json({ error: 'Cette tâche ne t\'a pas été confiée par l\'administrateur principal.' });
      req.adminId = admin.id;
      next();
    } catch (e) {
      res.status(e.status || 401).json({ error: e.message });
    }
  };
}

// Jeton de session signé (sans dépendance externe type JWT) : contient l'id du
// créateur + une expiration, signés avec une clé secrète. Si le jeton est modifié,
// la signature ne correspond plus et il est rejeté.
// Clé secrète des sessions : celle de Railway (SESSION_SECRET) si elle existe ; sinon une clé
// aléatoire créée une seule fois et gardée dans la base. Plus jamais de clé « par défaut » devinable.
let SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(48).toString('hex');
// Aucune demande n'est traitée avant que cette clé soit lue (connexion-gardee.js).
const sessionKey = connexionGardee.loadKey({ pool, first: SESSION_SECRET, set: (v) => { SESSION_SECRET = v; } });
const SESSION_DURATION_MS = 365 * 24 * 60 * 60 * 1000; // un an, renouvelé à chaque jour d'utilisation (/api/auth/renew)

function hmac(payload) { return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url'); }

// typ : 'admin' pour l'administration ; v : version de session (changer de mot de passe déconnecte les autres appareils).
function signSessionToken(id, { typ = 'creator', v = 0, sid = null, ttl, since = null } = {}) {
  const body = { sub: id, typ, v, exp: Date.now() + (ttl || SESSION_DURATION_MS) };
  if (sid) body.sid = sid; // appareil (« Mes connexions »)
  if (since) body.since = since; // administrateur : heure du mot de passe
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${payload}.${hmac(payload)}`;
}

function decodeSessionToken(token) {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature) throw new Error('Jeton malformé.');
  const expected = Buffer.from(hmac(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw new Error('Signature invalide.');
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (Date.now() > data.exp) throw new Error('Jeton expiré.');
  return data;
}

// Jeton d'utilisateur (un jeton d'administrateur n'est pas accepté ici).
function verifySessionToken(token) {
  const data = decodeSessionToken(token);
  if (data.typ === 'admin') throw new Error('Jeton administrateur.');
  if (sessions.isRevoked(data.sid)) throw new Error('Appareil déconnecté.');
  return data.sub;
}

const connexions = connexionGardee.create({ db, key: sessionKey, decode: decodeSessionToken, sign: signSessionToken });
connexionGardee.register({ app, db, requireAuth, sign: signSessionToken, sessions });

// ==================== AUTHENTIFICATION & 2FA ====================

// Inscription : crée le compte, déclenche l'envoi des deux codes de vérification.
app.post('/api/auth/register', rateLimitPhone('register', 40, 60 * 60 * 1000, "Trop d'inscriptions depuis ce téléphone. Réessaie dans une heure.", 300), async (req, res) => {
  if (await security.isBlocked(req.ip, req.deviceKey)) {
    await security.log('ip_bloquee', 'alerte', { ip: req.ip, req, detail: 'Inscription refusée : adresse bloquée' });
    return res.status(403).json({ error: 'Accès bloqué pour raisons de sécurité. Contacte l\'équipe Eaji si c\'est une erreur.' });
  }
  const { name, phone, password, countryCode, primaryContentType, language, currency } = req.body;
  const email = String(req.body.email || '').trim().toLowerCase() || null; // facultatif
  // La zone est déduite du pays (tous les pays du monde sont acceptés).
  const zone = zoneOf(req.body.countryCode);

  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Indique ton nom.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Adresse email invalide (exemple : nom@gmail.com). Tu peux aussi laisser ce champ vide.' });
  if (!phone || String(phone).replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
  if (!password || password.length < 8) return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' });
  if (!isKnownCountry(countryCode) || !VALID_ZONES.includes(zone)) return res.status(400).json({ error: 'Choisis ton pays.' });
  const city = cleanCity(req.body.city);
  if (!city) return res.status(400).json({ error: 'Indique ta ville.' });
  // Date de naissance (jour / mois / année) : sert à retrouver son compte (nouveau mot de passe automatique).
  const birthDate = req.body.birthDate ? accessRoutes.parseBirthDate(req.body.birthDate) : null;
  if (req.body.birthDate && !birthDate) return res.status(400).json({ error: 'Date de naissance invalide : choisis le jour, le mois et l\'année.' });

  const passwordHash = await bcrypt.hash(password, 12);
  // Toute devise connue est acceptée ; sans taux du jour, les montants s'affichent en dollars en attendant.
  const giftCurrency = isKnownCurrency(currency) || isSupportedCurrency(currency) ? String(currency).toUpperCase() : 'USD';
  // Toujours enregistré au format international (+243812345678), quelle que soit la façon de l'écrire.
  const cleanPhone = extrasRoutes.normalizePhone(phone, countryCode) || String(phone).replace(/[\s.()-]/g, '');

  // Numéro (écrit de n'importe quelle façon) ou email déjà enregistré (personne qui appuie une 2e fois sur
  // « Créer mon compte ») : jamais de blocage, on l'emmène directement vers son code de confirmation.
  // identifier : ce que la page doit utiliser pour se connecter juste après.
  const byPhone = (await extrasRoutes.findAccount(db, cleanPhone, countryCode)).creator;
  let byEmail = email ? await db.query('SELECT * FROM creators WHERE lower(email) = $1', [email]) : null;
  // Inscription commencée deux fois (deux comptes jamais ouverts) : l'email va au compte qui a le bon numéro.
  if (byPhone && byEmail && byPhone.id !== byEmail.id && !byPhone.first_login_at && !byEmail.first_login_at && byPhone.account_status !== 'suspendu') {
    await db.query('UPDATE creators SET email = NULL WHERE id = $1 AND first_login_at IS NULL', [byEmail.id]);
    byEmail = null;
  }
  const existing = [byPhone, byEmail].filter(Boolean).filter((r, i, a) => a.findIndex((x) => x.id === r.id) === i);
  if (existing.length) {
    const same = existing.length === 1 ? existing[0] : null;
    const samePassword = Boolean(same) && await bcrypt.compare(password, same.password_hash);
    // Son propre compte, déjà ouvert (même numéro, même mot de passe) : on l'emmène vers la connexion.
    if (samePassword && byPhone && same.first_login_at) {
      return res.json({ creatorId: same.id, existing: true, identifier: same.phone, message: 'Ce compte existe déjà : ton code de confirmation arrive.' });
    }
    // Compte jamais confirmé (le code n'a jamais été validé) : on le reprend avec les nouvelles informations (numéro ou email corrigé…).
    if (same && !same.first_login_at && same.account_status !== 'suspendu') {
      await db.query(
        `UPDATE creators SET name = $1, email = $2, phone = $3, password_hash = $4, country_code = $5, zone = $6,
           primary_content_type = $7, language = $8, gift_currency = $9, city = $10, session_version = session_version + 1,
           terms_accepted_at = CASE WHEN $11 THEN now() ELSE terms_accepted_at END
         WHERE id = $12`,
        [String(name).trim(), email, cleanPhone, samePassword ? same.password_hash : passwordHash, String(countryCode).toUpperCase(), zone,
         primaryContentType || 'video_courte', language || 'fr', giftCurrency, city, req.body.acceptTerms === true, same.id]);
      if (birthDate) await db.query('UPDATE creators SET birth_date = $1 WHERE id = $2', [birthDate, same.id]);
      return res.json({ creatorId: same.id, existing: true, identifier: cleanPhone, message: 'Ton compte a été mis à jour : ton code de confirmation arrive.' });
    }
    // On dit lequel des deux est déjà pris. Si c'est seulement l'email, le numéro est libre : la page propose de continuer sans cet email.
    const phoneTaken = Boolean(byPhone && (byPhone.first_login_at || byPhone.account_status === 'suspendu'));
    return res.status(409).json({
      code: 'compte_existe',
      champ: phoneTaken ? 'telephone' : 'email',
      identifier: phoneTaken ? byPhone.phone : email,
      error: phoneTaken ? 'Ce numéro a déjà un compte. Connecte-toi avec ton mot de passe, ou appuie sur « Mot de passe oublié ».'
        : 'Cet email a déjà un compte. Connecte-toi avec ton mot de passe, ou appuie sur « Mot de passe oublié ».',
    });
  }

  let creator;
  try {
    creator = await db.query(
      `INSERT INTO creators (name, email, phone, password_hash, country_code, zone, primary_content_type, language, gift_currency)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, country_code`,
      [String(name).trim(), email, cleanPhone, passwordHash, String(countryCode).toUpperCase(), zone,
       primaryContentType || 'video_courte', language || 'fr', giftCurrency]
    );
  } catch (e) {
    // Deux demandes en même temps (réseau lent, bouton touché deux fois) : la première vient de créer le compte, on continue avec lui.
    const mine = e.code === '23505' ? (await extrasRoutes.findAccount(db, cleanPhone, countryCode)).creator : null;
    if (!mine || !(await bcrypt.compare(password, mine.password_hash))) throw e;
    return res.json({ creatorId: mine.id, existing: true, identifier: mine.phone, message: 'Compte créé.' });
  }
  await db.query('UPDATE creators SET city = $1 WHERE id = $2', [city, creator.id]);
  if (birthDate) await db.query('UPDATE creators SET birth_date = $1 WHERE id = $2', [birthDate, creator.id]);
  if (req.body.acceptTerms === true) {
    await db.query('UPDATE creators SET terms_accepted_at = now() WHERE id = $1', [creator.id]);
  }
  // Pas d'envoi de code ici : le site enchaîne aussitôt sur la connexion, qui envoie UN seul code.
  // (Avant, deux codes différents partaient par email, et le premier ne marchait plus.)
  const smsCode = null;

  // (Plus de « commission d'ouverture » de 2 $ : personne ne la paie à l'inscription, c'était de l'argent non réel.)

  res.status(201).json({
    creatorId: creator.id,
    identifier: cleanPhone,
    message: 'Compte créé.',
    ...(smsCode ? { devCode: smsCode, devWarning: 'Mode test — aucun SMS réel envoyé. À retirer avant le vrai lancement.' } : {}),
  });
});

// Vérifie un des deux canaux (sms ou gmail). Le compte est actif
// seulement quand les deux sont vérifiés.
app.post('/api/auth/verify', rateLimitPhone('verify', 60, 15 * 60 * 1000), async (req, res) => {
  const { creatorId, channel } = req.body;
  const code = String(req.body.code || '');
  if (!/^[0-9a-f-]{36}$/i.test(String(creatorId || ''))) return res.status(400).json({ error: 'Code invalide ou expiré.' });
  const record = await db.query(
    'SELECT * FROM account_verifications WHERE creator_id = $1 AND channel = $2 AND verified = FALSE ORDER BY created_at DESC LIMIT 1',
    [creatorId, channel]
  );
  // Même règle que la connexion : 5 essais au plus par code.
  if (!record || Number(record.attempts || 0) >= 5 || new Date() > record.expires_at) return res.status(400).json({ error: 'Code invalide ou expiré.' });
  if (!(await bcrypt.compare(code, record.code_hash))) {
    await db.query('UPDATE account_verifications SET attempts = attempts + 1 WHERE id = $1', [record.id]);
    return res.status(400).json({ error: 'Code invalide ou expiré.' });
  }
  await db.query('UPDATE account_verifications SET verified = TRUE WHERE id = $1', [record.id]);
  res.json({ verified: true, channel });
});

// Connexion étape 1 : mot de passe. Déclenche l'envoi d'un OTP (2ème facteur).
const NEW_PASSWORD_HINT = 'Pour protéger ton compte, reçois un nouveau mot de passe par email ou par SMS : tu entres tout de suite.';
app.post('/api/auth/login', rateLimitPhone('login', 100, 15 * 60 * 1000, NEW_PASSWORD_HINT), async (req, res) => {
  const { deviceFingerprint } = req.body;
  const ipAddress = req.ip; // vraie adresse (jamais celle envoyée par le téléphone)
  const identifier = String(req.body.identifier || req.body.email || req.body.phone || '');
  // Adresse bloquée par l'administrateur (activité suspecte).
  if (await security.isBlocked(ipAddress, req.deviceKey)) {
    await security.log('ip_bloquee', 'alerte', { identifier, ip: ipAddress, req, detail: 'Connexion refusée : adresse bloquée' });
    return res.status(403).json({ error: 'Accès bloqué pour raisons de sécurité. Contacte l\'équipe Eaji si c\'est une erreur.' });
  }
  // Connexion avec l'email OU le numéro de téléphone.
  const found = await extrasRoutes.findAccount(db, req.body.identifier || req.body.email || req.body.phone, req.body.countryCode);
  if (found.ambiguous) return res.status(400).json({ error: "Plusieurs comptes ont ce numéro dans des pays différents : écris-le avec l'indicatif du pays (exemple : +243 812 345 678)." });
  const creator = found.creator;
  const via = found.via;
  // Mot de passe proposé, envoyé par email ou SMS (« Mot de passe oublié »), encore valable.
  const isSuggested = async () => {
    if (!creator || !creator.pending_temp_hash || !creator.pending_temp_until || new Date(creator.pending_temp_until) <= new Date()) return false;
    // Tapé avec une majuscule, un espace ou sans les tirets (« Kivo 4827 malu ») : accepté aussi.
    const typed = String(req.body.password || '').trim(), m = /^([a-z]{4})(\d{4})([a-z]{4})$/.exec(typed.toLowerCase().replace(/[^a-z0-9]/g, ''));
    return await bcrypt.compare(typed, creator.pending_temp_hash) || Boolean(m && await bcrypt.compare(`${m[1]}-${m[2]}-${m[3]}`, creator.pending_temp_hash));
  };
  // Trop d'essais ratés (15 minutes) : la personne reçoit un nouveau mot de passe au lieu d'attendre (protège contre le vol de mot de passe).
  // Compté par téléphone : quelqu'un d'autre qui se trompe ne bloque plus le propriétaire. En plus, 30 essais ratés au plus pour tout le
  // compte, sauf sur un téléphone où il est déjà ouvert : changer de téléphone à chaque essai ne sert à rien.
  // Le mot de passe reçu par email ou SMS passe quand même, et une connexion réussie remet le compteur à zéro.
  if (creator) {
    const fails = await db.query(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE CASE WHEN $2::text IS NULL THEN device_fingerprint IS NULL AND ip_address = $3 ELSE device_fingerprint = $2 END)::int AS own
       FROM login_attempts WHERE creator_id = $1 AND success = FALSE AND created_at > now() - interval '15 minutes'
         AND created_at > COALESCE((SELECT max(created_at) FROM login_attempts WHERE creator_id = $1 AND success = TRUE), '-infinity')`, [creator.id, req.deviceKey || null, ipAddress]);
    const paused = fails && (fails.own >= 8 || (fails.n >= 30 && !(await sessions.knownDevice(creator.id, req.deviceKey).catch(() => false))));
    if (paused && !(await isSuggested())) {
      await security.accountLocked({ creatorId: creator.id, ip: ipAddress, req });
      return res.status(429).json({ code: 'nouveau_mot_de_passe', error: NEW_PASSWORD_HINT });
    }
  }
  const password = req.body.password;

  let passwordOk = creator && (await bcrypt.compare(password || '', creator.password_hash)), suggested = false;
  // Mot de passe proposé : il devient le mot de passe quand il sert.
  // La personne peut le garder ou en choisir un autre ; il n'est plus lisible nulle part.
  if (!passwordOk && await isSuggested()) {
    passwordOk = suggested = true;
    const up = await db.query(
      `UPDATE creators SET password_hash = pending_temp_hash, pending_temp_hash = NULL, pending_temp_until = NULL, temp_password_enc = NULL,
         must_change_password = FALSE, session_version = session_version + 1 WHERE id = $1 RETURNING session_version`, [creator.id]);
    if (up) creator.session_version = up.session_version;
    await db.query("UPDATE password_help_requests SET status = 'traitee', handled_at = now() WHERE creator_id = $1 AND status = 'en_attente'", [creator.id]).catch(() => {});
  }

  await logLoginAttempt({ creatorId: creator?.id, ipAddress, deviceFingerprint: passwordOk ? deviceFingerprint : req.deviceKey || null, success: !!passwordOk });

  if (!passwordOk) {
    await security.loginFailed({ creatorId: creator?.id, identifier, ip: ipAddress, req });
    // Message clair (au lieu de « invalide ») : on dit ce qui ne va pas et quoi faire.
    if (!creator) {
      return res.status(401).json({ code: 'compte_introuvable', error: via === 'telephone'
        ? "Aucun compte avec ce numéro. Écris-le avec l'indicatif du pays (exemple : +243 812 345 678) ou crée ton compte."
        : 'Aucun compte avec cet email. Vérifie l\'orthographe, connecte-toi avec ton numéro de téléphone, ou crée ton compte.' });
    }
    return res.status(401).json({ code: 'mot_de_passe', error: 'Mot de passe incorrect. Réessaie (attention aux majuscules) ou appuie sur « Mot de passe oublié ».' });
  }
  await security.loginSucceeded({ creatorId: creator.id, ip: ipAddress, device: deviceFingerprint });
  if (creator.account_status && creator.account_status !== 'actif') {
    return res.status(403).json({ error: 'Ce compte est suspendu. Contacte l\'administrateur.' });
  }
  // Ce mot de passe vient d'arriver dans la boîte mail ou sur le téléphone du propriétaire : c'est déjà la preuve. Pas de deuxième code.
  if (suggested && req.body.direct === true) return res.json({ creatorId: creator.id, via, direct: true, suggested: true, ...(await finishLogin(creator.id, null, req)) });

  const sent = await sendLoginOtp(creator, via, req, { skipFirebase: req.body.skipFirebase === true });
  res.json(loginAnswer(creator, via, sent));
});
// Réponse envoyée à la page quand un code vient d'être créé. Le « ticket » prouve, pendant 30 minutes, que le bon mot de passe a été tapé.
function loginAnswer(creator, via, { code, channel, emailed, smsSent, device, emailTried, firebasePhone }) {
  // Un nouveau code à CHAQUE connexion. Il ne s'affiche à l'écran QUE sur un appareil déjà connecté à ce compte
  // (ou, en tout dernier recours, pour un compte sans email, sans SMS et sans aucun autre appareil connecté).
  // Sinon il part par email, par SMS, ou en notification sur l'autre téléphone où le compte est ouvert :
  // connaître le mot de passe ne suffit plus pour entrer dans le compte de quelqu'un.
  const showOnScreen = channel === 'ecran' || (LOGIN_CODE_ON_SCREEN && channel === 'gmail');
  const emailFailed = Boolean(emailTried) && !emailed;
  return {
    creatorId: creator.id,
    ticket: waitTicket(creator, via, channel),
    via,
    channel,
    emailed: !!emailed,
    smsSent: !!smsSent,
    device: device || null,
    ...(firebasePhone ? { firebasePhone } : {}),
    firstLogin: !creator.first_login_at,
    expiresInMinutes: LOGIN_CODE_MINUTES,
    message: showOnScreen ? 'Ton code de confirmation est affiché ci-dessous.'
      : channel === 'appareil' ? `Code envoyé en notification sur ton autre appareil connecté à Eaji (${device}).`
      : channel === 'firebase' ? 'Code envoyé par SMS.'
      : (emailed ? 'Code envoyé par email.' : 'Code envoyé par SMS.'),
    emailTo: emailed ? maskEmail(creator.email) : null,
    emailFailed,
    ...(showOnScreen ? { devCode: code } : {}),
  };
}
// Le mot de passe a été tapé juste : preuve signée, valable 30 minutes, tant que le mot de passe ne change pas.
const passMark = (c) => crypto.createHash('sha256').update('marque|' + c.password_hash).digest('base64url').slice(0, 12);
function waitTicket(creator, via, channel) {
  const body = Buffer.from(JSON.stringify({ id: creator.id, via, ch: channel, m: passMark(creator), exp: Date.now() + LOGIN_CODE_MINUTES * 60000 })).toString('base64url');
  return `${body}.${hmac('attente|' + body)}`;
}
async function readWaitTicket(t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig) return null;
  const a = Buffer.from(hmac('attente|' + body)), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let d; try { d = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (e) { return null; }
  if (!(d.exp > Date.now())) return null;
  const creator = await db.query('SELECT * FROM creators WHERE id = $1', [d.id]);
  return creator && passMark(creator) === d.m ? { ...d, creator } : null;
}

// « Je ne reçois pas le code » : personne ne reste bloqué devant cet écran.
//  - inscription (compte jamais ouvert) : la personne entre tout de suite. Son email, pas confirmé, est retiré : elle le remettra dans Profil.
//  - compte déjà ouvert, sur un nouveau téléphone : le code repart autrement (SMS, puis notification sur l'autre téléphone).
app.post('/api/auth/login/aide', rateLimitPhone('codeaide', 30, 15 * 60 * 1000), async (req, res) => {
  const t = await readWaitTicket(req.body && req.body.ticket);
  if (!t) return res.status(400).json({ code: 'ticket_expire', error: 'Ta demande a expiré : écris à nouveau ton numéro et ton mot de passe.' });
  const creator = t.creator;
  if (await security.isBlocked(req.ip, req.deviceKey)) return res.status(403).json({ error: 'Accès bloqué pour raisons de sécurité. Contacte l\'équipe Eaji si c\'est une erreur.' });
  if (creator.account_status && creator.account_status !== 'actif') return res.status(403).json({ error: 'Ce compte est suspendu. Contacte l\'administrateur.' });
  const sentLately = await db.query("SELECT COUNT(*)::int AS n FROM account_verifications WHERE creator_id = $1 AND created_at > now() - interval '15 minutes'", [creator.id]);
  if (sentLately.n >= 12 && (creator.first_login_at || req.body.encore === true)) {
    return res.status(429).json({ code: 'trop_envois', error: creator.first_login_at ? 'Beaucoup de codes viennent d\'être envoyés : tous marchent encore. Regarde tes messages, ou réessaie dans 15 minutes.'
      : 'Beaucoup de codes viennent d\'être envoyés : tous marchent encore. Si rien n\'arrive, touche « Je ne reçois pas le code ».' });
  }
  // Même demande, même moyen : un nouveau code (sans retaper le mot de passe).
  if (req.body.encore === true) return res.json(loginAnswer(creator, t.via, await sendLoginOtp(creator, t.via, req, { skipFirebase: req.body.skipFirebase === true })));
  if (!creator.first_login_at) {
    const removed = creator.email ? maskEmail(creator.email) : null;
    if (removed) await db.query('UPDATE creators SET email = NULL WHERE id = $1 AND first_login_at IS NULL', [creator.id]);
    await security.log('inscription_sans_code', 'info', { creatorId: creator.id, ip: req.ip, req, detail: `Inscription finie sans le code${removed ? ` (email pas confirmé, retiré : ${removed})` : ''}` }).catch(() => {});
    return res.json({ creatorId: creator.id, direct: true, emailRemoved: removed, ...(await finishLogin(creator.id, null, req)) });
  }
  const sent = await sendLoginOtp(creator, t.via, req, { skipEmail: true, skipFirebase: t.ch === 'firebase' || req.body.skipFirebase === true, never: creator.email ? 'ecran' : null });
  if (!sent) {
    return res.json({ channel: 'aucun', error: t.via === 'telephone' ? 'Aucun autre moyen pour ce compte en ce moment. Regarde encore dans tes emails (et les spams), ou touche « Recevoir un nouveau mot de passe ».'
      : 'Pour recevoir le code par SMS, reviens en arrière et écris ton numéro de téléphone à la place de l\'email.' });
  }
  res.json(loginAnswer(creator, t.via, sent));
});


// Connexion étape 2 : validation de l'OTP → émission de la session.
// Tous les codes envoyés dans les 30 dernières minutes marchent, pas seulement le dernier : un email lent, ou l'ancien message ouvert
// à la place du nouveau, ne bloque plus personne. En tout, 15 essais faux au plus en 30 minutes : impossible de deviner.
const MAX_CODE_TRIES = 15;
app.post('/api/auth/login/verify-2fa', rateLimitPhone('otp', 100, 15 * 60 * 1000), async (req, res) => {
  const { creatorId } = req.body;
  const code = String(req.body.code || '');
  if (!/^[0-9a-f-]{36}$/i.test(String(creatorId || ''))) return res.status(401).json({ error: 'Code invalide.' });
  const records = await db.all(
    'SELECT * FROM account_verifications WHERE creator_id = $1 AND verified = FALSE AND expires_at > now() ORDER BY created_at DESC LIMIT 8', [creatorId]);
  // Aucun code en cours : il faut en demander un nouveau.
  if (!records.length) return res.status(401).json({ code: 'code_expire', error: 'Ce code n\'est plus valable : un nouveau code arrive.' });
  const typed = code.replace(/\D/g, '');
  // Compte d'examen Google Play : code fixe accepté pour CE SEUL compte (voir isPlayReviewCode).
  if (await isPlayReviewCode(creatorId, typed)) return res.json(await finishLogin(creatorId, records[0].id, req));
  const wrong = await db.query("SELECT COALESCE(SUM(attempts), 0)::int AS n FROM account_verifications WHERE creator_id = $1 AND created_at > now() - interval '30 minutes'", [creatorId]);
  if (wrong.n >= MAX_CODE_TRIES) {
    const c = await db.query('SELECT first_login_at FROM creators WHERE id = $1', [creatorId]);
    return res.status(429).json({ code: 'trop_codes', nouveau: !(c && c.first_login_at), error: c && c.first_login_at ? 'Trop de codes faux. Touche « Recevoir un nouveau mot de passe », ou attends 30 minutes.'
      : 'Trop de codes faux. Touche « Je ne reçois pas le code » pour continuer.' });
  }
  let good = null;
  if (typed.length === 6) for (const r of records) if (await bcrypt.compare(typed, r.code_hash)) { good = r; break; }
  if (!good) {
    const last = records[0];
    await db.query('UPDATE account_verifications SET attempts = attempts + 1 WHERE id = $1', [last.id]);
    await security.codeFailed({ creatorId, ip: req.ip, attempts: wrong.n, req });
    const left = MAX_CODE_TRIES - 1 - wrong.n;
    return res.status(401).json({ code: 'code_faux', attemptsLeft: left, error: 'Ce code ne correspond pas. Vérifie les 6 chiffres.' });
  }
  res.json(await finishLogin(creatorId, good.id, req));
});
// Compte d'examen Google Play : les examinateurs de Google ne peuvent pas recevoir le code envoyé par email.
// Variables (seulement sur Railway / Render) :
//   PLAY_REVIEW_ACCOUNT = email ou numéro de téléphone du compte de test réservé à Google
//   PLAY_REVIEW_CODE    = code fixe de 6 chiffres
// Pour ce seul compte, ce code est accepté EN PLUS du code normal (le mot de passe reste obligatoire,
// les essais restent limités). Tous les autres comptes : rien ne change. Sans les deux variables : désactivé.
const PLAY_REVIEW_ACCOUNT = String(process.env.PLAY_REVIEW_ACCOUNT || '').trim().toLowerCase();
const PLAY_REVIEW_CODE = String(process.env.PLAY_REVIEW_CODE || '').trim();
const PLAY_REVIEW_ON = Boolean(PLAY_REVIEW_ACCOUNT) && /^\d{6}$/.test(PLAY_REVIEW_CODE);
if (PLAY_REVIEW_ACCOUNT && !PLAY_REVIEW_ON) console.warn("[Eaji] PLAY_REVIEW_CODE doit faire exactement 6 chiffres : compte d'examen Google Play désactivé.");
else if (PLAY_REVIEW_ON) console.log("[Eaji] Compte d'examen Google Play activé (un seul compte).");
async function isPlayReviewCode(creatorId, typed) {
  if (!PLAY_REVIEW_ON || typed.length !== 6) return false;
  const a = Buffer.from(typed), b = Buffer.from(PLAY_REVIEW_CODE);
  if (!require('crypto').timingSafeEqual(a, b)) return false;
  const c = await db.query('SELECT email, phone FROM creators WHERE id = $1', [creatorId]);
  if (!c) return false;
  const digits = (x) => String(x || '').replace(/\D/g, '');
  return String(c.email || '').trim().toLowerCase() === PLAY_REVIEW_ACCOUNT
    || (digits(PLAY_REVIEW_ACCOUNT).length >= 8 && digits(c.phone) === digits(PLAY_REVIEW_ACCOUNT));
}
// Code accepté (le nôtre, ou celui du SMS Firebase) : la connexion est ouverte.
async function finishLogin(creatorId, recordId, req) {
  // Entrée réussie : aucun des codes envoyés avant ne peut plus servir.
  await db.query('UPDATE account_verifications SET verified = TRUE, attempts = 0 WHERE creator_id = $1 AND (verified = FALSE OR attempts > 0)', [creatorId]);
  await db.query('UPDATE creators SET first_login_at = COALESCE(first_login_at, now()) WHERE id = $1', [creatorId]);
  const c = await db.query('SELECT session_version, must_change_password FROM creators WHERE id = $1', [creatorId]);
  const sid = await sessions.createSession(creatorId, req).catch(() => null);
  const token = signSessionToken(creatorId, { v: Number(c?.session_version || 0), sid });
  // Connecté avec un mot de passe provisoire de l'administrateur : il doit en choisir un nouveau tout de suite.
  return { token, mustChangePassword: Boolean(c && c.must_change_password) };
}
const firebase = firebaseRoutes.register({ app, db, rateLimit, normalizePhone: (p, cc) => extrasRoutes.dialable(extrasRoutes.normalizePhone(p, cc)), finishLogin, security });
empreinteRoutes.register({ app, db, bcrypt, requireAuth, rateLimit, keys: empreinte, sessions, signSessionToken, security, notify,
  trySendEmail: (...a) => trySendEmail(...a), pin, phoneModel: securityRoutes.phoneModel,
  allowedOrigins: new Set(['https://eaji.org', 'https://www.eaji.org', ...(process.env.PUBLIC_SITE_URL ? [new URL(process.env.PUBLIC_SITE_URL).origin] : [])]) });

// SMS réel via Twilio — s'active automatiquement dès que les 3 variables
// TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_PHONE_NUMBER sont présentes
// sur Railway. Tant qu'elles n'y sont pas, le code reste exposé en clair dans
// la réponse API (mode test) pour que l'inscription/connexion reste testable.
// ⚠️ Ne jamais ouvrir de vrais paiements tant que SMS_PROVIDER_CONNECTED n'est
// pas vrai — sinon n'importe qui connaissant un téléphone peut usurper un compte.
const SMS_PROVIDER_CONNECTED = !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER);

let twilioClient = null;
if (SMS_PROVIDER_CONNECTED) {
  twilioClient = require('twilio')(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
} else {
  console.warn('⚠️  Twilio non configuré — les codes de vérification restent en mode test (exposés dans la réponse API, jamais envoyés par vrai SMS).');
}

async function sendSmsReal(toPhone, body) {
  await twilioClient.messages.create({
    to: extrasRoutes.dialable(toPhone),
    from: process.env.TWILIO_PHONE_NUMBER,
    body,
  });
}

// Email réel et GRATUIT via Gmail — s'active dès que GMAIL_USER et
// GMAIL_APP_PASSWORD sont présents sur Railway. GMAIL_APP_PASSWORD n'est PAS
// le mot de passe normal du compte Gmail : c'est un "mot de passe d'application"
// à 16 caractères, généré depuis myaccount.google.com/apppasswords (nécessite
// la validation en 2 étapes activée sur ce compte Gmail — gratuit, aucune carte
// bancaire requise).
// Deux façons d'envoyer les emails :
//  - Brevo (recommandé) : passe par le web (HTTPS), jamais bloqué par Railway, gratuit jusqu'à 300 emails/jour.
//    Variables : BREVO_API_KEY et BREVO_SENDER_EMAIL (l'adresse d'expéditeur validée chez Brevo).
//  - Gmail (SMTP) : bloqué par Railway sauf sur l'offre Pro.
const BREVO_CONNECTED = !!(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);
const GMAIL_CONNECTED = !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
const EMAIL_PROVIDER_CONNECTED = BREVO_CONNECTED || GMAIL_CONNECTED;

let mailTransporter = null;
if (GMAIL_CONNECTED && !BREVO_CONNECTED) {
  mailTransporter = require('nodemailer').createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    // Échouer vite si l'hébergeur bloque l'envoi (au lieu d'attendre plusieurs minutes).
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 8000,
  });
}
if (BREVO_CONNECTED) console.log('[Eaji] Emails envoyés via Brevo.');
else if (GMAIL_CONNECTED) console.warn('[Eaji] Emails via Gmail (SMTP) : Railway le bloque hors offre Pro. Si les codes n\'arrivent pas, ils s\'afficheront à l\'écran.');
else console.warn('⚠️  Aucun envoi d\'email configuré — les codes s\'affichent à l\'écran.');

// Après un échec du service d'envoi, on n'essaie plus pendant 2 minutes : le code part autrement tout de suite.
let emailBrokenUntil = 0;

// Gmail (SMTP) : on vérifie dès le démarrage, puis toutes les 10 minutes, si l'envoi est possible.
// S'il est bloqué, les codes s'affichent directement à l'écran, sans faire attendre personne.
async function checkSmtpReachable() {
  if (!mailTransporter) return;
  try {
    await Promise.race([mailTransporter.verify(), new Promise((_, r) => setTimeout(() => r(new Error('délai dépassé')), 6000))]);
    emailBrokenUntil = 0;
  } catch (e) {
    emailBrokenUntil = Date.now() + 11 * 60 * 1000;
    console.warn('[Eaji] Envoi Gmail impossible depuis ce serveur (' + e.message + ') : les codes seront affichés à l\'écran.');
  }
}
checkSmtpReachable();
setInterval(checkSmtpReachable, 10 * 60 * 1000).unref();

async function sendEmailReal(toEmail, subject, text) {
  // Rappel anti-phishing en bas de chaque email.
  text = `${text}\n\n—\n🔒 Tape tes codes et ton mot de passe SEULEMENT sur https://eaji.org (ou dans l'application Eaji). Si une autre page, un fichier ou un message te les demande, c'est un piège.\nL'équipe Eaji ne te demandera jamais ton mot de passe, ton code ou ton code PIN (ni par message, ni par WhatsApp, ni par téléphone). Ne les donne à personne.`;
  if (BREVO_CONNECTED) {
    const res = await fetch(process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: process.env.BREVO_SENDER_EMAIL, name: 'Eaji' },
        to: [{ email: toEmail }],
        subject,
        textContent: text,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw Object.assign(new Error(`Brevo ${res.status} : ${(await res.text()).slice(0, 200)}`), { onlyThis: res.status === 400 });
    return;
  }
  await mailTransporter.sendMail({ from: process.env.GMAIL_USER, to: toEmail, subject, text });
}

// Envoie un email en attendant au plus 8 secondes. Renvoie true si c'est parti.
// force : essayer même juste après une panne (mot de passe oublié : c'est souvent le seul moyen).
async function trySendEmail(toEmail, subject, text, { force = false } = {}) {
  if (!EMAIL_PROVIDER_CONNECTED || (!force && Date.now() < emailBrokenUntil)) return false;
  try {
    await Promise.race([
      sendEmailReal(toEmail, subject, text),
      new Promise((_, reject) => setTimeout(() => reject(new Error('délai dépassé')), 6000)),
    ]);
    emailBrokenUntil = 0; // l'envoi remarche
    return true;
  } catch (e) {
    console.error('[Eaji] Échec envoi email :', e.message);
    // Adresse refusée : seulement cet email. Service d'envoi en panne : on n'insiste pas pendant 2 minutes (le code part autrement).
    if (!e.onlyThis && !(Number(e.responseCode) >= 500 && e.command === 'RCPT TO')) emailBrokenUntil = Date.now() + 2 * 60 * 1000;
    return false;
  }
}

// Choisit le meilleur canal disponible pour un code de connexion, en
// privilégiant toujours le gratuit (email) tant que Twilio n'est pas payé.
// Écrit dans account_verifications avec le canal réellement utilisé, pour
// que verify-2fa retrouve le bon enregistrement peu importe le canal.
// Où envoyer le code de connexion (le 2e verrou du compte) :
//   1. appareil déjà connecté à ce compte (depuis le dernier changement de mot de passe) → affiché à l'écran ;
//   2. sinon par email (si le compte en a un), 3. par SMS (si Twilio est payé),
//   (toute première connexion juste après l'inscription, sans email : à l'écran, comme avant)
//   4. en notification sur l'autre appareil où le compte est ouvert (comme WhatsApp ou Google) ;
//   5. dernier recours (aucun email, aucun SMS, aucun autre appareil) : affiché à l'écran, et le propriétaire est prévenu.
// skipEmail / skipFirebase : moyen déjà essayé, « Je ne reçois pas le code ». never: 'ecran' : jamais à l'écran (renvoie null si rien d'autre).
async function sendLoginOtp(creator, via = 'email', req = null, { skipFirebase = false, skipEmail = false, never = null } = {}) {
  const code = crypto.randomInt(100000, 999999).toString();
  const codeHash = await bcrypt.hash(code, 10);
  const minutes = `${LOGIN_CODE_MINUTES} minutes`;
  const save = (channel) => db.query(
    `INSERT INTO account_verifications (creator_id, channel, code_hash, expires_at) VALUES ($1, $2, $3, now() + $4::interval)`,
    [creator.id, channel, codeHash, minutes]);
  const deviceKey = req && req.deviceKey;
  let emailTried = false;
  if (await sessions.knownDevice(creator.id, deviceKey).catch(() => false)) { await save('sms'); return { code, channel: 'ecran', known: true }; }
  if (creator.email && EMAIL_PROVIDER_CONNECTED && !skipEmail) {
    await save('gmail');
    const site = String(process.env.PUBLIC_SITE_URL || 'https://eaji.org').replace(/\/+$/, '');
    const sent = await trySendEmail(creator.email, 'Eaji — ton code de connexion', `Ton code de connexion : ${code} (valable ${LOGIN_CODE_MINUTES} minutes).\n\nSur ton téléphone, touche ce lien pour entrer directement dans Eaji (le code s'écrit tout seul) :\n${site}/index.html?lid=${creator.id}&lc=${code}\n\nNe le donne à personne, même à quelqu'un qui dit être de l'équipe Eaji. Si ce n'est pas toi qui essaies de te connecter, change ton mot de passe.`);
    if (sent) return { code, channel: 'gmail', emailed: true };
    emailTried = true; // l'email n'est pas parti
  }
  // SMS par Firebase (10 gratuits par jour) : c'est la page qui l'envoie ; le serveur vérifie ensuite le jeton de Google.
  // Première connexion : la moitié des SMS gratuits au plus, pour en garder aux mots de passe oubliés.
  if (!skipFirebase && await firebase.canUse(creator, via, { half: !creator.first_login_at }).catch(() => false)) {
    await save('firebase');
    await firebase.noteSent(creator.id).catch(() => {});
    return { code, channel: 'firebase', firebasePhone: extrasRoutes.dialable(extrasRoutes.normalizePhone(creator.phone, creator.country_code)), emailTried };
  }
  if (SMS_PROVIDER_CONNECTED && creator.phone) {
    await save('sms');
    const sent = await sendSmsReal(creator.phone, `Eaji — ton code de connexion : ${code}. Ne le donne à personne.`).then(() => true, (e) => { console.error('Échec envoi SMS Twilio :', e.message); return false; });
    if (sent) return { code, channel: 'sms', smsSent: true };
  }
  // Toute première connexion juste après l'inscription (compte encore jamais ouvert, sans email) : code à l'écran, comme avant.
  if (!creator.first_login_at) { await save('sms'); return { code, channel: 'ecran', first: true, emailTried }; }
  const where = deviceLabelOf(req);
  const others = await sessions.activeDevices(creator.id).catch(() => []);
  if (!others.length && never === 'ecran') return null;
  await save('sms');
  if (others.length) {
    await notify(creator.id, 'securite', `🔐 Code de connexion Eaji : ${code} — demandé sur un nouvel appareil (${where}). Ne le donne à personne. Si ce n'est pas toi, change ton mot de passe dans Profil.`, 's-profil',
      { title: '🔐 Code de connexion Eaji', body: `${code} — demandé sur ${where}. Ne le donne à personne.` });
    return { code, channel: 'appareil', device: others[0].device || 'ton téléphone', emailTried };
  }
  notify(creator.id, 'securite', `🔐 Ton compte vient d'être ouvert sur un nouvel appareil (${where}). Si ce n'est pas toi, change ton mot de passe tout de suite et ajoute ton email dans Profil.`, 's-profil').catch(() => {});
  return { code, channel: 'ecran', emailTried };
}
function deviceLabelOf(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  const os = /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'appareil';
  const br = /EdgA?\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'navigateur';
  return `${os} · ${br}`;
}

// Code de connexion : valable 30 minutes. Connexion avec l'email : envoyé par email uniquement ; connexion
// avec le numéro : affiché à l'écran (ou SMS). Un nouveau code est créé à chaque connexion.
const LOGIN_CODE_MINUTES = 30;
// LOGIN_CODE_ON_SCREEN=1 (seulement pour des essais) : affiche aussi le code des connexions par email.
const LOGIN_CODE_ON_SCREEN = ['1', 'true', 'oui', 'yes'].includes(String(process.env.LOGIN_CODE_ON_SCREEN || '').toLowerCase());
// « jimmy@gmail.com » → « ji***@gmail.com » (montré à l'écran pour dire où le code est parti).
function maskEmail(e) {
  const [u, d] = String(e).split('@');
  return d ? `${u.slice(0, Math.min(2, u.length))}***@${d}` : '';
}

async function sendVerificationCode(creatorId, channel, destination) {
  const code = crypto.randomInt(100000, 999999).toString();
  const codeHash = await bcrypt.hash(code, 10);
  await db.query(
    `INSERT INTO account_verifications (creator_id, channel, code_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '10 minutes')`,
    [creatorId, channel, codeHash]
  );

  if (channel === 'sms' && SMS_PROVIDER_CONNECTED) {
    try {
      await sendSmsReal(destination, `Eaji — ton code de vérification : ${code} (valable 10 minutes). Ne le donne à personne.`);
    } catch (e) {
      console.error('Échec envoi SMS Twilio :', e.message);
      // On ne bloque pas l'inscription/connexion si Twilio échoue temporairement,
      // mais le code n'a alors été transmis nulle part — à surveiller en prod.
    }
    return null;
  }

  if (channel === 'gmail' && EMAIL_PROVIDER_CONNECTED) {
    try {
      await sendEmailReal(destination, 'Eaji — confirme ton compte', `Ton code de vérification : ${code} (valable 10 minutes).`);
    } catch (e) {
      console.error('Échec envoi email Gmail :', e.message);
    }
    return null;
  }

  return code; // mode test : aucun des deux canaux n'est configuré pour ce type d'envoi
}

async function logLoginAttempt({ creatorId, ipAddress, deviceFingerprint, success }) {
  const suspicious = await isSuspiciousAttempt(creatorId, ipAddress, deviceFingerprint);
  await db.query(
    `INSERT INTO login_attempts (creator_id, ip_address, device_fingerprint, success, flagged)
     VALUES ($1, $2, $3, $4, $5)`,
    [creatorId, ipAddress, deviceFingerprint, success, suspicious]
  );
  if (suspicious) await notifyAccountOwnerImmediately(creatorId);
}

async function isSuspiciousAttempt(creatorId, _ipAddress, _deviceFingerprint) {
  const recentFailures = await db.query(
    "SELECT COUNT(*) FROM login_attempts WHERE creator_id = $1 AND success = FALSE AND created_at > now() - interval '15 minutes'",
    [creatorId]
  );
  return recentFailures?.count >= 3; // seuil à ajuster
}

async function notifyAccountOwnerImmediately(_creatorId) {
  // Brancher notification push + email immédiate ici.
}

// ==================== PROFIL & CONFIDENTIALITÉ ====================

// Le solde n'est jamais renvoyé à quelqu'un d'autre que le propriétaire.
// Historique réel des paiements du créateur connecté.
app.get('/api/creators/me/transactions', requireAuth, async (req, res) => {
  const transactions = await db.all(
    'SELECT amount, currency, status, period_start, period_end, created_at FROM transactions WHERE creator_id = $1 ORDER BY created_at DESC LIMIT 50',
    [req.creatorId]
  );
  res.json({ transactions });
});

app.get('/api/creators/:id', requireAuth, async (req, res) => {
  const creator = await db.query('SELECT * FROM creators WHERE id = $1', [req.params.id]);
  if (!creator) return res.status(404).json({ error: 'Compte introuvable.' });
  const isOwner = req.creatorId === req.params.id;

  const publicProfile = {
    id: creator.id,
    name: creator.name,
    zone: creator.zone,
    photoUrl: await createDownloadUrl(creator.photo_url).catch(() => null),
    subscriberCount: creator.subscriber_count_public || isOwner ? creator.subscriber_count : undefined,
  };

  if (isOwner) {
    const balance = await db.query('SELECT * FROM creator_balances WHERE creator_id = $1', [creator.id]);
    // Un compte neuf n'a pas encore de ligne de solde : on renvoie 0 au lieu de planter.
    // Solde et numéro de retrait : seulement avec le code secret (s'il en a un).
    const walletOpen = await pin.unlocked(req);
    publicProfile.balance = walletOpen ? (balance ? balance.balance : 0) : undefined;
    publicProfile.currency = balance ? balance.currency : 'USD';
    publicProfile.withdrawalPhone = walletOpen ? creator.withdrawal_phone : undefined;
    publicProfile.walletLocked = !walletOpen;
    publicProfile.countryCode = creator.country_code;
    publicProfile.city = creator.city;
    publicProfile.primaryContentType = creator.primary_content_type;
    publicProfile.verificationStatus = creator.verification_status;
    publicProfile.email = creator.email;
    publicProfile.phone = creator.phone;
    publicProfile.language = creator.language;
    publicProfile.giftCurrency = creator.gift_currency;
    publicProfile.profileVisibility = creator.profile_visibility;
    publicProfile.subscriberCountPublic = !creator.subscriber_count_hidden;
    publicProfile.followersListPublic = !creator.followers_hidden;
    publicProfile.allowMessages = !creator.messages_off_at;
    publicProfile.allowCalls = !creator.calls_off_at;
    publicProfile.premiumUntil = await money.premiumUntil(creator.id);
    publicProfile.monetized = isMonetizedCreator(creator.country_code, creator.phone);
    publicProfile.monetizationReason = monetizationReason(creator.country_code, creator.phone);
    // Payé seulement avec le Premium (sinon : cadeaux des lives uniquement).
    publicProfile.earns = publicProfile.monetized && Boolean(publicProfile.premiumUntil);
    publicProfile.likesReceived = await likesReceived(creator.id);
  }

  res.json(publicProfile);
});

app.patch('/api/creators/me/visibility', requireAuth, async (req, res) => {
  const { profileVisibility, subscriberCountPublic } = req.body;
  await db.query(
    'UPDATE creators SET profile_visibility = COALESCE($1, profile_visibility), subscriber_count_public = COALESCE($2, subscriber_count_public), subscriber_count_hidden = COALESCE(NOT $2::boolean, subscriber_count_hidden) WHERE id = $3',
    [profileVisibility, subscriberCountPublic, req.creatorId]
  );
  // Liste de mes abonnés, messages privés, appels : ouverts ou fermés. La réponse dit ce qui est vraiment enregistré.
  const choix = (v) => (typeof v === 'boolean' ? v : null);
  const now = await db.query(
    `UPDATE creators SET followers_hidden = COALESCE(NOT $2::boolean, followers_hidden),
            messages_off_at = CASE WHEN $3::boolean IS NULL THEN messages_off_at WHEN $3::boolean THEN NULL ELSE COALESCE(messages_off_at, now()) END,
            calls_off_at = CASE WHEN $4::boolean IS NULL THEN calls_off_at WHEN $4::boolean THEN NULL ELSE COALESCE(calls_off_at, now()) END
     WHERE id = $1 RETURNING followers_hidden, messages_off_at, calls_off_at`,
    [req.creatorId, choix(req.body.followersListPublic), choix(req.body.allowMessages), choix(req.body.allowCalls)]);
  res.json({ updated: true, followersListPublic: !now.followers_hidden, allowMessages: !now.messages_off_at, allowCalls: !now.calls_off_at });
});

// Changement de mot de passe : exige l'ancien mot de passe avant d'accepter le nouveau.
// Fonctionne pour un créateur (requireAuth) comme pour un administrateur (à adapter avec requireAdminAuth
// si un système de session admin séparé est mis en place).
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'Le nouveau mot de passe doit contenir au moins 8 caractères.' });
  }

  const creator = await db.query('SELECT password_hash FROM creators WHERE id = $1', [req.creatorId]);
  const currentOk = creator && (await bcrypt.compare(currentPassword, creator.password_hash));
  if (!currentOk) {
    return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
  }

  const newHash = await bcrypt.hash(newPassword, 12);
  // Les autres appareils sont déconnectés ; ce téléphone reçoit une nouvelle session.
  const row = await db.query(`UPDATE creators SET password_hash = $1, session_version = session_version + 1,
     temp_password_enc = NULL, must_change_password = FALSE WHERE id = $2 RETURNING session_version`, [newHash, req.creatorId]);
  await db.query("UPDATE password_help_requests SET status = 'traitee', handled_at = now() WHERE creator_id = $1 AND status = 'en_attente'", [req.creatorId]);
  await security.log('mot_de_passe_change', 'info', { creatorId: req.creatorId, ip: req.ip, detail: 'Mot de passe changé par le propriétaire (autres appareils déconnectés)' });
  if (req.sessionId) await db.query('UPDATE user_sessions SET session_version = $2 WHERE id = $1', [req.sessionId, row.session_version]).catch(() => {});
  await empreinte.keepOnly(req.creatorId, req.sessionId, req.deviceKey, row.session_version); // ce téléphone garde son empreinte, les autres non
  res.json({ updated: true, token: signSessionToken(req.creatorId, { v: row.session_version, sid: req.sessionId }) });
});

// ==================== RÉMUNÉRATION & PAIEMENTS ====================

// Monétisation réservée aux créateurs des pays éligibles (voir world-countries.js).
async function monetizationOf(creatorId) {
  const c = await db.query('SELECT country_code, phone FROM creators WHERE id = $1', [creatorId]);
  if (!c) return { monetized: false, reason: 'pays' };
  return { monetized: isMonetizedCreator(c.country_code, c.phone), reason: monetizationReason(c.country_code, c.phone) };
}

// Ville : 2 à 60 caractères, espaces nettoyés.
function cleanCity(v) {
  const c = String(v || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  return c.length >= 2 ? c : null;
}

// Créateurs ayant un Premium actif parmi une liste (une seule requête pour tout le fil).
async function premiumSet(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Set();
  const rows = await db.all('SELECT DISTINCT creator_id FROM premium_subscriptions WHERE ends_at > now() AND creator_id = ANY($1::uuid[])', [`{${uniq.join(',')}}`]);
  return new Set(rows.map((r) => r.creator_id));
}

// Être payé (vidéos, ventes, cadeaux sur les publications, rémunération mensuelle) : pays éligible ET compte Premium.
// Un compte gratuit reçoit seulement les cadeaux de ses lives.
async function earningsOf(creatorId) {
  const m = await monetizationOf(creatorId);
  if (!m.monetized) return m;
  if (!(await money.premiumUntil(creatorId))) return { monetized: false, reason: 'premium' };
  return m;
}

app.get('/api/creators/:id/eligibility', requireAuth, async (req, res) => {
  if (req.params.id !== req.creatorId) return res.status(403).json({ error: 'Ces chiffres sont privés.' }); // gains d'un autre : jamais
  const { subscribers, views } = await getLatestMetrics(req.params.id);
  const m = await earningsOf(req.params.id);
  const result = calculateEligibility(subscribers, views);
  res.json({ ...result, eligible: m.monetized && result.eligible, monetized: m.monetized, monetizationReason: m.reason });
});

// Vues reçues pendant un mois (« AAAA-MM ») sur toutes les publications d'un créateur.
async function monthlyViewsOf(creatorId, period) {
  const p = period || new Date().toISOString().slice(0, 7);
  const r = await db.query(
    `SELECT COUNT(*)::int AS n FROM content_view_log v
     WHERE v.creator_id = $1 AND v.day >= ($2 || '-01')::date AND v.day < ($2 || '-01')::date + interval '1 month'
       AND NOT EXISTS (SELECT 1 FROM content_items ci WHERE ci.id = v.content_id AND ci.ai_generated)`, [creatorId, p]);
  return r ? r.n : 0;
}

app.get('/api/creators/:id/payout-preview', requireAuth, async (req, res) => {
  if (req.params.id !== req.creatorId) return res.status(403).json({ error: 'Ces chiffres sont privés.' }); // gains d'un autre : jamais
  const { subscribers, views } = await getLatestMetrics(req.params.id);
  const currency = isSupportedCurrency(req.query.currency) ? String(req.query.currency).toUpperCase() : 'USD';
  const m = await earningsOf(req.params.id);
  // Estimation sur la période en cours (règle des 70 % de vues et paliers des grands comptes).
  const monthlyViews = (await money.premiumUntil(req.params.id))
    ? await cycles.currentPeriodViews(req.params.id).catch(() => 0)
    : await monthlyViewsOf(req.params.id);
  const payout = payoutInCurrency({ subscribers, views, monthlyViews, currency });
  const viewsInfo = { monthlyViews, requiredMonthlyViews: Math.ceil(subscribers * 0.7) };
  if (!m.monetized) {
    return res.json({ subscribers, views, ...viewsInfo, ...payout, eligible: false, amount: 0, monetized: false, monetizationReason: m.reason });
  }
  res.json({ subscribers, views, ...viewsInfo, ...payout, monetized: true });
});

// Liste des pays où les créateurs peuvent gagner de l'argent.
app.get('/api/countries/monetized', (req, res) => {
  res.json({ monetized: [...MONETIZED_COUNTRIES] });
});

app.post('/api/payouts/withdraw', requireAuth, requirePayments, async (req, res) => {
  const { amount, currency } = req.body;
  if (typeof amount !== 'number' || amount <= 0) {
    return res.status(400).json({ error: 'Indique un montant de retrait positif.' });
  }
  const creator = await db.query('SELECT country_code FROM creators WHERE id = $1', [req.creatorId]);
  const providerConfig = resolvePaymentProvider(creator.country_code);

  if (providerConfig.provider === PROVIDER.MANUAL_REVIEW) {
    return res.status(422).json({ error: 'Pays non encore configuré pour les retraits — revue manuelle nécessaire.' });
  }

  const commission = calculateWithdrawalCommission(amount, currency);
  // await db.query('INSERT INTO admin_commissions ...', buildCommissionRecord({ ... }));
  // Déclencher ensuite le virement réel via providerConfig.provider / providerConfig.aggregator.

  res.json({ status: 'pending', provider: providerConfig.provider, netToCreator: commission.netToCreator });
});

async function getLatestMetrics(creatorId) {
  const row = await db.query(
    'SELECT subscriber_count FROM subscriber_counts WHERE creator_id = $1 ORDER BY verified_at DESC LIMIT 1',
    [creatorId]
  );
  const views = await db.query(
    'SELECT COALESCE(SUM(view_count), 0) AS total FROM content_items WHERE creator_id = $1 AND NOT ai_generated', // vues des contenus IA : jamais comptées
    [creatorId]
  );
  // Abonnés : ceux qui suivent le créateur sur Eaji (ou un chiffre vérifié plus élevé s'il existe).
  const followers = await db.query('SELECT COUNT(*)::int AS total FROM follows WHERE followed_id = $1', [creatorId]);
  return {
    subscribers: Math.max(Number(row?.subscriber_count || 0), Number(followers?.total || 0)),
    views: Number(views?.total || 0),
  };
}

// ==================== CONTENUS & MODÉRATION ====================

// Étape 1 de l'envoi d'un fichier : le site demande une adresse temporaire,
// puis envoie le fichier directement au stockage (B2), puis appelle POST /api/content.
app.post('/api/content/upload-url', requireAuth, async (req, res) => {
  if (!STORAGE_CONNECTED) {
    return res.status(503).json({ error: "Le stockage de fichiers n'est pas encore activé sur le serveur." });
  }
  const { contentType, fileName, mimeType, fileSizeBytes } = req.body;
  const sizeCheck = validateFileSize(contentType, fileSizeBytes);
  if (!sizeCheck.valid) return res.status(400).json({ error: sizeCheck.error });

  const storageKey = buildStorageKey(req.creatorId, fileName);
  const uploadUrl = await createUploadUrl(storageKey, mimeType);
  res.json({ uploadUrl, storageKey });
});

// Chemin relais : si le navigateur ne peut pas envoyer directement à B2, il envoie le
// fichier ici et le serveur le transmet. La clé doit avoir été délivrée à ce créateur.
const MAX_RELAY_BYTES = 1024 * 1024 * 1024; // 1 Go, la plus grande limite (vidéos)
app.put('/api/content/upload-proxy', requireAuth, async (req, res) => {
  if (!STORAGE_CONNECTED) {
    return res.status(503).json({ error: "Le stockage de fichiers n'est pas encore activé sur le serveur." });
  }
  const storageKey = String(req.query.key || '');
  if (!storageKey.startsWith(`${req.creatorId}/`) || storageKey.includes('..')) {
    return res.status(403).json({ error: 'Envoi non autorisé pour ce fichier.' });
  }
  const length = Number(req.headers['content-length']);
  if (!length || length > MAX_RELAY_BYTES) {
    return res.status(400).json({ error: 'Taille de fichier invalide ou trop grande.' });
  }
  await uploadThroughServer(storageKey, req.headers['content-type'], req, length);
  res.json({ uploaded: true });
});

// Longueur des textes : 5 000 mots pour une publication, 2 000 mots pour un message.
const countWords = (s) => (String(s || '').trim().match(/\S+/g) || []).length;
const PUB_MAX_WORDS = 5000, PUB_MAX_CHARS = 60000, MSG_MAX_WORDS = 2000, MSG_MAX_CHARS = 25000;
function textTooLong(text, kind) {
  const [maxW, maxC] = kind === 'message' ? [MSG_MAX_WORDS, MSG_MAX_CHARS] : [PUB_MAX_WORDS, PUB_MAX_CHARS];
  if (countWords(text) > maxW || String(text || '').length > maxC) {
    return kind === 'message' ? 'Message trop long : 2 000 mots au maximum.' : 'Texte trop long : 5 000 mots au maximum.';
  }
  return null;
}
// Fonds proposés pour les publications texte (la même liste que dans l'appli).
const TEXT_BGS = ['or', 'turquoise', 'corail', 'violet', 'nuit', 'foret', 'orange', 'ocean', 'couchant', 'aurore', 'galaxie', 'feu',
  'bonbon', 'peche', 'menthe', 'pagne', 'points', 'rayures', 'confettis', 'vagues'];
const textBgOf = (v) => (TEXT_BGS.includes(String(v)) ? String(v) : null);

// Plusieurs fichiers du même type dans une seule publication (les mêmes nombres que dans l'application).
const MULTI_MAX = { video_courte: 6, video_longue: 6, film: 6, photo: 10, musique: 10, podcast: 10, livre: 10, pdf: 10, powerpoint: 10 };
function moreFilesOf(body, creatorId) {
  const list = Array.isArray(body.more) ? body.more : [];
  if (!list.length) return { files: [] };
  const max = MULTI_MAX[body.contentType] || 1;
  if (list.length + 1 > max) return { error: `${max} fichiers au maximum pour ce type de publication.` };
  const files = [], seen = new Set([String(body.storageUrl || '')]);
  for (const m of list) {
    const key = String((m && m.storageUrl) || '');
    if (!key.startsWith(`${creatorId}/`) || key.includes('..') || key.length > 400 || seen.has(key)) return { error: 'Fichier non autorisé.', status: 403 };
    seen.add(key);
    const size = validateFileSize(body.contentType, m.fileSizeBytes);
    if (!size.valid) return { error: size.error };
    const seconds = Number(m.durationSeconds) > 0 ? Math.round(Number(m.durationSeconds)) : null;
    if (VIDEO_TYPES.includes(body.contentType) && seconds > MAX_VIDEO_SECONDS) return { error: 'Une vidéo ne peut pas dépasser 60 minutes.' };
    files.push({ key, size: m.fileSizeBytes, seconds, name: String(m.name || '').trim().slice(0, 120) || null, dims: mediaDims(m.mediaWidth, m.mediaHeight), thumb: thumbOf(m, creatorId) });
  }
  return { files };
}
// Ajoute la liste des fichiers aux publications qui en ont plusieurs (jamais pour un contenu payant pas encore débloqué).
async function withMedia(items) {
  const rows = items.length ? await db.all('SELECT content_id, position, storage_key, name, duration_seconds, width, height, thumb_key FROM content_media WHERE content_id = ANY($1::uuid[]) ORDER BY content_id, position', [items.map((i) => i.id)]) : [];
  const by = new Map(); for (const r of rows) { if (!by.has(r.content_id)) by.set(r.content_id, []); by.get(r.content_id).push(r); }
  for (const it of items) {
    const list = by.get(it.id); if (!list || list.length < 2) continue;
    it.media_count = list.length;
    if (it.locked || !it.fileUrl) continue;
    it.media = await Promise.all(list.map(async (m) => ({ url: m.position ? await createDownloadUrl(m.storage_key).catch(() => null) : it.fileUrl,
      thumbUrl: m.position ? (m.thumb_key ? await createDownloadUrl(m.thumb_key).catch(() => null) : null) : it.thumbUrl, name: m.name, w: m.width, h: m.height, seconds: m.duration_seconds })));
  }
  return items;
}

app.post('/api/content', requireAuth, async (req, res) => {
  const { contentType, title, visibilityScope, fileSizeBytes } = req.body;
  let { storageUrl } = req.body;
  // Publication texte : pas de fichier, seulement le texte et son fond.
  const textOnly = contentType === 'publication' && !storageUrl;
  if (!String(title || '').trim()) return res.status(400).json({ error: textOnly ? 'Écris le texte de ta publication.' : 'Ajoute un titre.' });
  const tooLong = textTooLong(title, 'publication');
  if (tooLong) return res.status(400).json({ error: tooLong });
  if (textOnly) {
    if (req.body.salePrice !== undefined && req.body.salePrice !== null && req.body.salePrice !== '') {
      return res.status(400).json({ error: 'Une publication texte ne peut pas être vendue.' });
    }
    storageUrl = '';
  } else {
    const sizeCheck = validateFileSize(contentType, fileSizeBytes);
    if (!sizeCheck.valid) return res.status(400).json({ error: sizeCheck.error });
  }

  // Durée des vidéos (lue par le téléphone avant l'envoi) : 60 minutes au maximum.
  let durationSeconds = Number(req.body.durationSeconds) > 0 ? Math.round(Number(req.body.durationSeconds)) : null;
  const firstSeconds = durationSeconds, more = textOnly ? { files: [] } : moreFilesOf(req.body, req.creatorId);
  if (more.error) return res.status(more.status || 400).json({ error: more.error });
  // Plusieurs vidéos : la plus longue compte pour la règle des vidéos de plus de 3 minutes.
  if (more.files.length) durationSeconds = Math.max(0, durationSeconds || 0, ...more.files.map((m) => m.seconds || 0)) || null;
  if (VIDEO_TYPES.includes(contentType) && durationSeconds > MAX_VIDEO_SECONDS) {
    return res.status(400).json({ error: 'Une vidéo ne peut pas dépasser 60 minutes.' });
  }
  const sale = await parseSalePrice(req.body.salePrice, req.creatorId);
  if (sale.error) return res.status(400).json({ error: sale.error });
  // Impossible de publier le fichier de quelqu'un d'autre (ex. un contenu payant) avec sa clé.
  if (!textOnly && (!String(storageUrl || '').startsWith(`${req.creatorId}/`) || String(storageUrl).includes('..'))) {
    return res.status(403).json({ error: 'Fichier non autorisé.' });
  }

  // Son repris d'une autre publication (éditeur) : seulement un son gratuit et visible de tous.
  let soundId = null;
  if (req.body.soundContentId && /^[0-9a-f-]{36}$/i.test(String(req.body.soundContentId))) {
    const snd = await db.query(
      `SELECT c.id FROM content_items c JOIN creators cr ON cr.id = c.creator_id
       WHERE c.id = $1 AND c.status = 'actif' AND c.visibility_scope = 'public' AND cr.account_status = 'actif'`, [req.body.soundContentId]);
    soundId = snd ? snd.id : null;
  }
  // Marques d'outils d'intelligence artificielle trouvées dans le fichier par le téléphone (Sora, Veo, Meta AI…).
  const aiMarkers = (Array.isArray(req.body.aiMarkers) ? req.body.aiMarkers : []).map((m) => String(m).slice(0, 60)).slice(0, 5);
  // Même envoi reçu deux fois (même numéro d'envoi) : on renvoie la publication déjà enregistrée, sans doublon.
  const clientRef = /^[A-Za-z0-9_-]{8,64}$/.test(String(req.body.clientRef || '')) ? String(req.body.clientRef) : null;
  if (clientRef) {
    const already = await db.query('SELECT id, status FROM content_items WHERE creator_id = $1 AND client_ref = $2', [req.creatorId, clientRef]);
    if (already) return res.status(200).json({ contentId: already.id, status: already.status, duplicate: true });
  }
  const content = await db.query(
    `INSERT INTO content_items (creator_id, content_type, title, storage_url, file_size_bytes, visibility_scope, duration_seconds, sale_price, status, sound_content_id, ai_generated, ai_source, client_ref, allow_download, comments_off)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (creator_id, client_ref) WHERE client_ref IS NOT NULL DO NOTHING RETURNING id, status`,
    [req.creatorId, contentType, title, storageUrl, fileSizeBytes || null, visibilityScope || 'public', durationSeconds, sale.skip ? null : sale.value,
     // Détection de nudité impossible sur le téléphone (pas de réseau…) : la publication attend l'équipe Eaji.
     !textOnly && req.body.safetyCheck === 'non_verifie' ? 'en_revue' : 'actif', soundId,
     aiMarkers.length > 0, aiMarkers.length ? `Marque IA dans le fichier : ${aiMarkers.join(', ')}` : null, clientRef, req.body.allowDownload !== false, req.body.allowComments === false]
  );
  if (!content) { // le même envoi est arrivé en même temps par un autre chemin : un seul est gardé
    const same = await db.query('SELECT id, status FROM content_items WHERE creator_id = $1 AND client_ref = $2', [req.creatorId, clientRef]);
    return res.status(200).json({ contentId: same && same.id, status: same && same.status, duplicate: true });
  }
  if (textOnly) await db.query('UPDATE content_items SET text_bg = $2 WHERE id = $1', [content.id, textBgOf(req.body.textBg)]);
  // Image d'aperçu préparée par le téléphone (image de la vidéo, photo réduite ou texte sur son fond).
  const thumb = thumbOf(req.body, req.creatorId);
  if (thumb) await db.query('UPDATE content_items SET thumb_key = $2, thumb_w = $3, thumb_h = $4 WHERE id = $1', [content.id, thumb.key, thumb.w, thumb.h]);
  // Vidéo sans image d'aperçu (téléphone qui n'a pas pu la faire) : le serveur la tire de la vidéo, sans faire attendre.
  else if (!textOnly && typeof thumbs !== 'undefined') thumbs.ensure({ id: content.id, creator_id: req.creatorId, content_type: contentType, storage_url: storageUrl, thumb_key: null }).catch(() => {});
  // Format d'origine de la vidéo (mesuré par le téléphone avant l'envoi).
  const dims = mediaDims(req.body.mediaWidth, req.body.mediaHeight);
  if (dims) await db.query('UPDATE content_items SET media_width = $2, media_height = $3 WHERE id = $1', [content.id, dims.w, dims.h]);
  if (more.files.length) {
    const all = [{ key: storageUrl, size: fileSizeBytes, seconds: firstSeconds, name: String(req.body.name || '').trim().slice(0, 120) || null, dims, thumb }, ...more.files];
    for (let k = 0; k < all.length; k++) {
      const m = all[k];
      await db.query('INSERT INTO content_media (content_id, position, storage_key, name, file_size_bytes, duration_seconds, width, height, thumb_key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING',
        [content.id, k, m.key, m.name, m.size || null, m.seconds, m.dims ? m.dims.w : null, m.dims ? m.dims.h : null, m.thumb ? m.thumb.key : null]);
    }
  }
  // Vidéo importée depuis un lien : la source est gardée et affichée.
  const imported = engage.importSiteOf(req.body.importedFrom);
  if (imported) await db.query('UPDATE content_items SET imported_from = $1 WHERE id = $2', [imported.url.slice(0, 500), content.id]);
  // Paroles de la chanson écrites au moment de publier (facultatif).
  if (req.body.lyrics) await music.saveOnPublish(content.id, req.body.lyrics).catch(() => {});
  // Contenu identique déjà publié (même fichier ou même lien) : repéré pour l'administration, jamais rémunéré.
  await cycles.markDuplicate(content.id, { fingerprint: req.body.fingerprint, sourceFingerprint: req.body.sourceFingerprint,
    importedFrom: imported ? imported.url.slice(0, 500) : null }).catch(() => null);
  // Deuxième vérification par le serveur, directement sur le fichier stocké (sans faire attendre).
  if (!aiMarkers.length && !textOnly) (async () => { for (const k of [storageUrl, ...more.files.map((m) => m.key)]) await watch.checkAiInStorage(content.id, k); })().catch(() => {});
  watch.flag({ creatorId: req.creatorId, source: 'publication', refId: content.id, origin: 'texte', text: title }).catch(() => {});
  res.status(201).json({ contentId: content.id, status: content.status });
  if (content.status === 'actif') notifyFollowersNewPost(content.id).catch(() => {});
  else if (agentRef) agentRef.detecter(content.id).catch(() => {}); // pas vérifiée sur le téléphone : le serveur regarde tout de suite
});

// ==== Nouvelle publication : les abonnés sont prévenus (cloche + notification sur le téléphone + nombre sur l'icône) ====
// Une seule fois par publication, même si plusieurs serveurs essaient (la ligne est « réservée » d'abord).
// Une publication mise en ligne plus tard (vérifiée par l'équipe ou par l'IA) est prise par la vérification de chaque minute.
const POST_KIND_WORDS = { video_courte: 'une vidéo', video_longue: 'une vidéo', film: 'un film', photo: 'une photo', musique: 'une musique',
  podcast: 'un podcast', livre: 'un livre', pdf: 'un document', powerpoint: 'une présentation' };
async function notifyFollowersNewPost(contentId) {
  const c = await db.query(
    `UPDATE content_items c SET followers_notified_at = now() FROM creators cr
     WHERE c.id = $1 AND cr.id = c.creator_id AND c.status = 'actif' AND cr.account_status = 'actif' AND c.followers_notified_at IS NULL
     RETURNING c.id, c.title, c.content_type, c.creator_id, cr.name`, [contentId]);
  if (!c) return 0;
  const fans = await db.all(
    `SELECT f.follower_id AS id FROM follows f JOIN creators x ON x.id = f.follower_id
     WHERE f.followed_id = $1 AND x.account_status = 'actif'
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = f.follower_id AND b.blocked_id = $1) OR (b.blocker_id = $1 AND b.blocked_id = f.follower_id))
     LIMIT 20000`, [c.creator_id]);
  const what = POST_KIND_WORDS[c.content_type] || ''; // publication texte : « a publié : … »
  const t = String(c.title || '').replace(/\s+/g, ' ').trim();
  const shortTitle = t.length > 70 ? `${t.slice(0, 70)}…` : t;
  const did = `a publié${what ? ` ${what}` : ''}${shortTitle ? ` : « ${shortTitle} »` : ''}`;
  const text = `📢 ${c.name} ${did}`;
  for (const f of fans) {
    await notify(f.id, 'nouvelle_publication', text, `post:${c.id}`, { title: `📢 ${c.name}`, body: did.charAt(0).toUpperCase() + did.slice(1) }).catch(() => {});
  }
  return fans.length;
}
// Publications mises en ligne après coup (vérification) : abonnés prévenus dans la minute.
setInterval(async () => {
  try {
    const rows = await db.all(
      `SELECT id FROM content_items WHERE status = 'actif' AND followers_notified_at IS NULL AND created_at > now() - interval '3 days'
       ORDER BY created_at LIMIT 20`);
    for (const r of rows) await notifyFollowersNewPost(r.id).catch(() => {});
  } catch (e) { /* base indisponible : nouvel essai dans une minute */ }
}, 60000).unref();

// Sons d'Eaji : les vidéos et musiques gratuites et publiques, réutilisables dans l'éditeur (« utiliser ce son »).
app.get('/api/sounds', requireAuth, async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  const rows = await db.all(
    `SELECT c.id, c.title, c.content_type, c.duration_seconds, c.sale_price, c.storage_url, cr.id AS creator_id, cr.name AS creator_name,
            (SELECT COUNT(*)::int FROM content_items u WHERE u.sound_content_id = c.id AND u.status = 'actif') AS uses
     FROM content_items c JOIN creators cr ON cr.id = c.creator_id
     WHERE c.status = 'actif' AND c.visibility_scope = 'public' AND cr.account_status = 'actif'
       AND c.content_type IN ('video_courte', 'video_longue', 'musique')
       AND ($1 = '' OR c.title ILIKE '%' || $1 || '%' OR cr.name ILIKE '%' || $1 || '%')
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = c.creator_id AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = c.creator_id))
     ORDER BY uses DESC, c.created_at DESC LIMIT 60`, [q.replace(/[%_\\]/g, ''), req.creatorId]);
  // Seulement les sons gratuits : un contenu payant ne peut pas être repris.
  const access = await money.accessMap(null, rows);
  const sounds = [];
  for (const r of rows) {
    const a = access.get(r.id);
    if (a.locked || a.forSale) continue;
    sounds.push({ id: r.id, title: r.title, creatorName: r.creator_name, kind: r.content_type, duration: r.duration_seconds, uses: r.uses,
      url: await createDownloadUrl(r.storage_url).catch(() => null) });
    if (sounds.length >= 30) break;
  }
  res.json({ sounds: sounds.filter((s) => s.url) });
});

// ==== Arrière-plans virtuels (éditeur et live) ====
// Petites images gardées dans la base : servies directement par Eaji (aucun réglage de stockage nécessaire).
const BG_CATEGORIES = ['nature', 'maison', 'voiture', 'bureau', 'ville', 'autre'];
function imageMime(buf) {
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
app.get('/api/backgrounds', async (req, res) => {
  const rows = await db.all('SELECT id, name, category FROM backgrounds ORDER BY category, created_at DESC');
  res.json({ backgrounds: rows.map((b) => ({ ...b, url: `/api/backgrounds/${b.id}/image` })), categories: BG_CATEGORIES });
});
app.get('/api/backgrounds/:id/image', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).end();
  const b = await db.query('SELECT mime_type, image FROM backgrounds WHERE id = $1', [req.params.id]);
  if (!b) return res.status(404).end();
  // (selon la version du pilote PostgreSQL, l'image arrive en octets ou en texte « \x… »)
  if (typeof b.image === 'string') b.image = Buffer.from(b.image.replace(/^\\x/, ''), 'hex');
  res.statusCode = 200;
  res.setHeader('Content-Type', b.mime_type);
  res.setHeader('Content-Length', b.image.length);
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.end(b.image);
});
// Lit l'image envoyée telle quelle (4 Mo au maximum).
function readImageBody(req, max) {
  return new Promise((resolve) => {
    if (Number(req.headers['content-length']) > max) return resolve('trop_gros');
    const chunks = []; let n = 0, done = false;
    req.on('data', (c) => { n += c.length; if (n > max) { if (!done) { done = true; resolve('trop_gros'); } req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', () => { if (!done) { done = true; resolve(null); } });
  });
}
app.post('/api/admin/backgrounds', requireAdminPermission('gerer_arriere_plans'), async (req, res) => {
  const body = await readImageBody(req, 4 * 1024 * 1024);
  if (body === 'trop_gros') return res.status(413).json({ error: 'Image trop lourde (4 Mo maximum).' });
  req.body = body;
  const name = String(req.query.name || '').trim().slice(0, 60);
  const category = BG_CATEGORIES.includes(req.query.category) ? req.query.category : null;
  if (!name || !category) return res.status(400).json({ error: 'Nom et catégorie obligatoires.' });
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  const mime = buf && imageMime(buf);
  if (!mime) return res.status(400).json({ error: 'Image JPEG, PNG ou WebP attendue.' });
  const b = await db.query('INSERT INTO backgrounds (name, category, mime_type, image) VALUES ($1, $2, $3, $4) RETURNING id',
    [name, category, mime, buf]);
  res.status(201).json({ id: b.id });
});
app.delete('/api/admin/backgrounds/:id', requireAdminPermission('gerer_arriere_plans'), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: 'Arrière-plan introuvable.' });
  const b = await db.query('DELETE FROM backgrounds WHERE id = $1 RETURNING id', [req.params.id]);
  if (!b) return res.status(404).json({ error: 'Arrière-plan introuvable.' });
  res.json({ deleted: true });
});

// Le live se débloque à 50 abonnés (distinct du seuil de rémunération à 1000).
app.get('/api/creators/:id/live-eligibility', requireAuth, async (req, res) => {
  const { subscribers } = await getLatestMetrics(req.params.id);
  res.json({ eligible: isLiveEligible(subscribers), threshold: LIVE_SUBSCRIBER_THRESHOLD, subscribers });
});

app.post('/api/live/start', requireAuth, async (req, res) => {
  const { subscribers } = await getLatestMetrics(req.creatorId);
  if (!isLiveEligible(subscribers)) {
    return res.status(403).json({ error: `Live réservé aux créateurs ayant au moins ${LIVE_SUBSCRIBER_THRESHOLD} abonnés.` });
  }
  // Un seul live à la fois : un ancien live resté ouvert (téléphone éteint…) est fermé.
  await db.query("UPDATE live_sessions SET status = 'termine', ended_at = now() WHERE creator_id = $1 AND status = 'en_cours'", [req.creatorId]);
  // Type de live : vidéo (par défaut), audio ou podcast (avec un titre d'épisode).
  const liveType = ['video', 'audio', 'podcast'].includes(req.body && req.body.type) ? req.body.type : 'video';
  const liveTitle = String((req.body && req.body.title) || '').trim().slice(0, 120) || null;
  // Live payant (billet d'entrée) ou gratuit avec cadeaux : le créateur choisit le prix au départ.
  let ticketPrice = null;
  if (req.body && req.body.ticketPrice !== undefined && req.body.ticketPrice !== null && req.body.ticketPrice !== '') {
    ticketPrice = Math.round(Number(req.body.ticketPrice) * 100) / 100;
    if (!(ticketPrice >= SALE_PRICE_MIN && ticketPrice <= SALE_PRICE_MAX)) {
      return res.status(400).json({ error: `Le prix du billet doit être entre ${SALE_PRICE_MIN} $ et ${SALE_PRICE_MAX} $.` });
    }
  }
  const session = await db.query(
    'INSERT INTO live_sessions (creator_id, live_type, title, ticket_price) VALUES ($1, $2, $3, $4) RETURNING id',
    [req.creatorId, liveType, liveType === 'podcast' ? liveTitle : null, ticketPrice]
  );
  // Les abonnés sont prévenus que le live commence.
  const host = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
  const what = liveType === 'audio' ? '🎙️ est en live audio' : liveType === 'podcast' ? `🎧 enregistre un podcast en direct${liveTitle ? ` : « ${liveTitle} »` : ''}` : 'est en direct';
  await db.query(
    `INSERT INTO notifications (creator_id, kind, text, link)
     SELECT follower_id, 'live', $2, $3 FROM follows WHERE followed_id = $1`,
    [req.creatorId, liveType === 'video' ? `🔴 ${host.name} est en direct maintenant !` : `🔴 ${host.name} ${what} maintenant !`, `live:${session.id}`]
  ).catch(() => {});
  res.status(201).json({ liveSessionId: session.id });
});

// Seul le créateur peut terminer SON live.
app.post('/api/live/:id/end', requireAuth, async (req, res) => {
  const live = await db.query(
    "UPDATE live_sessions SET status = 'termine', ended_at = now() WHERE id = $1 AND creator_id = $2 AND status = 'en_cours' RETURNING id",
    [req.params.id, req.creatorId]
  );
  if (!live) return res.status(404).json({ error: 'Live introuvable ou déjà terminé.' });
  await db.query('UPDATE live_viewers SET left_at = now() WHERE live_id = $1 AND left_at IS NULL', [live.id]);
  await db.query("INSERT INTO live_events (live_id, author_id, kind, text) VALUES ($1, $2, 'fin', 'Le live est terminé.')", [live.id, req.creatorId]);
  res.json({ ended: true });
});

// Ancien cadeau enregistré sans paiement : remplacé par le paiement en ligne (purpose « cadeau » / « cadeau_live »).
app.post('/api/gifts', requireAuth, (req, res) => {
  res.status(402).json({ code: 'paiement_requis', error: 'Un cadeau se paie en ligne (mobile money, carte ou PayPal) : utilise le bouton 🎁 Cadeau.' });
});

// Lecteur de musique avec effets (basses, écho, 8D…) : le navigateur n'applique les effets que si le fichier
// l'autorise. Le stockage B2 ne l'autorise pas toujours : la musique passe alors par ce relais, qui l'autorise.
// Seuls les fichiers du stockage d'Eaji (adresse signée, donc déjà autorisée) sont acceptés.
let MEDIA_PREFIX = null;
async function storagePrefix() {
  if (MEDIA_PREFIX === null) {
    const probe = await createDownloadUrl('__eaji_probe__').catch(() => null);
    if (!probe) return '';
    const u = new URL(probe), i = u.pathname.indexOf('__eaji_probe__');
    MEDIA_PREFIX = u.origin + (i >= 0 ? u.pathname.slice(0, i) : '/');
  }
  return MEDIA_PREFIX;
}
app.get('/api/media/proxy', rateLimit('mediaproxy', 1200, 60 * 60 * 1000), async (req, res) => {
  let u;
  try { u = new URL(String(req.query.u || '')); } catch (e) { return res.status(400).json({ error: 'Adresse invalide.' }); }
  const prefix = await storagePrefix();
  if (!prefix || !(u.origin + u.pathname).startsWith(prefix) || u.pathname.includes('..')) return res.status(403).json({ error: 'Fichier non autorisé.' });
  const ac = new AbortController();
  req.on('close', () => ac.abort());
  let up;
  try { up = await fetch(u.href, { headers: req.headers.range ? { Range: req.headers.range } : {}, signal: ac.signal }); }
  catch (e) { return res.status(502).json({ error: 'Fichier indisponible pour le moment.' }); }
  const type = up.headers.get('content-type') || '';
  if (!up.ok || !/^(audio|video)\/|^application\/octet-stream/.test(type)) {
    ac.abort();
    return res.status(up.ok ? 415 : up.status).json({ error: 'Fichier indisponible.' });
  }
  res.status(up.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = up.headers.get(h); if (v) res.setHeader(h, v);
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  const body = require('stream').Readable.fromWeb(up.body);
  body.on('error', () => res.destroy());
  body.pipe(res);
});

// Image d'aperçu envoyée par l'auteur : seulement un fichier de son propre dossier.
function thumbOf(body, creatorId) {
  const key = String((body && body.thumbKey) || '');
  if (!key || !key.startsWith(`${creatorId}/`) || key.includes('..') || key.length > 300) return null;
  const d = mediaDims(body.thumbWidth, body.thumbHeight);
  return { key, w: d ? d.w : null, h: d ? d.h : null };
}
// Anciennes publications sans image d'aperçu : l'auteur (et lui seul) la prépare depuis l'appli.
app.post('/api/content/:id/thumb', requireAuth, rateLimit('thumb', 120, 60 * 60 * 1000), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const thumb = thumbOf(req.body, req.creatorId);
  if (!thumb) return res.status(400).json({ error: 'Image d\'aperçu invalide.' });
  const done = await db.query(`UPDATE content_items SET thumb_key = $3, thumb_w = $4, thumb_h = $5
    WHERE id = $1 AND creator_id = $2 AND status = 'actif' RETURNING id`, [req.params.id, req.creatorId, thumb.key, thumb.w, thumb.h]);
  if (!done) return res.status(404).json({ error: 'Publication introuvable.' });
  res.json({ ok: true });
});

// Largeur × hauteur d'une vidéo (entiers raisonnables), sinon null.
function mediaDims(w, h) {
  w = Math.round(Number(w)); h = Math.round(Number(h));
  return w >= 16 && h >= 16 && w <= 10000 && h <= 10000 ? { w, h } : null;
}
// Anciennes vidéos publiées sans leur format : le premier téléphone qui la lit donne sa taille
// (seulement si elle est encore inconnue ; cela ne change que la forme du cadre dans le fil).
app.post('/api/content/:id/dims', rateLimit('dims', 300, 60 * 60 * 1000), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const dims = mediaDims(req.body && req.body.width, req.body && req.body.height);
  if (!dims) return res.status(400).json({ error: 'Taille invalide.' });
  await db.query(`UPDATE content_items SET media_width = $2, media_height = $3
    WHERE id = $1 AND media_width IS NULL AND content_type IN ('video_courte', 'video_longue', 'film', 'telechargement')`, [req.params.id, dims.w, dims.h]);
  res.json({ ok: true });
});

// Fil de contenus publics (découverte) : les plus récents en premier,
// avec le nom du créateur et les compteurs likes/commentaires.
// Publications telles qu'affichées dans le fil (une seule si contentId est donné : publication partagée).
// Publications visibles par la personne (pays choisi, publiques ou de ses abonnements, comptes non bloqués).
const FEED_WHERE = `c.status = 'actif' AND cr.account_status = 'actif'
       AND ($1::text IS NULL OR cr.country_code = ANY(string_to_array($1::text, ',')))
       AND (c.visibility_scope = 'public'
            OR c.creator_id = $2
            OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $2 AND f.followed_id = c.creator_id))
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = c.creator_id AND b.blocked_id = $2)
                                                OR (b.blocker_id = $2 AND b.blocked_id = c.creator_id))`;
// Le fil montre les 50 publications les plus récentes. Plus de visibilité pour les membres Premium : leurs publications
// de la semaine restent dans le fil même au-delà de ces 50 (jusqu'à 20 de plus), toujours à leur place dans l'ordre des dates.
async function feedIds(viewerId, country, types) {
  const rows = await db.all(
    `SELECT c.id, (c.created_at > now() - interval '7 days'
                   AND EXISTS (SELECT 1 FROM premium_subscriptions ps WHERE ps.creator_id = cr.id AND ps.ends_at > now())) AS boost
     FROM content_items c JOIN creators cr ON cr.id = c.creator_id
     WHERE ${FEED_WHERE}
       AND ($3::text[] IS NULL OR c.content_type = ANY($3::text[]))
     ORDER BY c.created_at DESC LIMIT 300`, [country, viewerId, types || null]);
  const ids = []; let extra = 0;
  rows.forEach((r, i) => { if (i < 50) ids.push(r.id); else if (r.boost && extra < 20) { ids.push(r.id); extra++; } });
  return ids;
}
// Vidéos des comptes Premium qui ont le plus de j'aime (visibles par cette personne) : l'application les montre après les publications
// récentes, avec les publications sponsorisées ; une fois vues, elles disparaissent et reviennent après 2 jours.
async function popularIds(viewerId, country) {
  const rows = await db.all(
    `SELECT c.id FROM (SELECT content_id, COUNT(*)::int AS n FROM content_likes GROUP BY content_id ORDER BY n DESC LIMIT 500) l
     JOIN content_items c ON c.id = l.content_id JOIN creators cr ON cr.id = c.creator_id
     WHERE ${FEED_WHERE} AND c.content_type IN ('video_courte', 'video_longue', 'film')
       AND EXISTS (SELECT 1 FROM premium_subscriptions ps WHERE ps.creator_id = cr.id AND ps.ends_at > now())
     ORDER BY l.n DESC, c.created_at DESC LIMIT 12`, [country, viewerId]);
  return rows.map((r) => r.id);
}
async function feedItems(viewerId, country, contentId, onlyIds) {
  const items = await db.all(
    `SELECT c.id, c.title, c.content_type, c.created_at, c.visibility_scope,
            c.storage_url, c.duration_seconds, c.sale_price, c.sound_content_id, c.ai_generated, c.media_width, c.media_height, c.text_bg, (c.storage_url = '') AS text_only, c.thumb_key, c.light_key, c.allow_download, c.comments_off, cr.messages_off_at IS NOT NULL AS creator_messages_off, (c.view_count + c.read_count) AS view_count,
            (SELECT s.title FROM content_items s WHERE s.id = c.sound_content_id) AS sound_title,
            (SELECT scr.name FROM content_items s JOIN creators scr ON scr.id = s.creator_id WHERE s.id = c.sound_content_id) AS sound_creator_name,
            cr.id AS creator_id, cr.name AS creator_name, cr.country_code AS creator_country, cr.photo_url AS creator_photo_key,
            cr.phone AS creator_phone,
            EXISTS (SELECT 1 FROM premium_subscriptions ps WHERE ps.creator_id = cr.id AND ps.ends_at > now()) AS creator_premium,
            EXISTS (SELECT 1 FROM premium_subscriptions ps WHERE ps.creator_id = cr.id AND ps.ends_at > now() AND ps.plan LIKE 'entreprise%') AS creator_business,
            (SELECT COUNT(*) FROM content_likes WHERE content_id = c.id) AS like_count,
            (SELECT COUNT(*) FROM content_comments WHERE content_id = c.id) AS comment_count,
            (SELECT COUNT(*)::int FROM content_reposts WHERE content_id = c.id) AS repost_count,
            (SELECT COUNT(*)::int FROM content_saves WHERE content_id = c.id AND kind = 'favori') AS favorite_count,
            c.imported_from,
            EXISTS (SELECT 1 FROM content_likes l WHERE l.content_id = c.id AND l.creator_id = $2) AS liked,
            EXISTS (SELECT 1 FROM content_saves s WHERE s.content_id = c.id AND s.creator_id = $2 AND s.kind = 'favori') AS is_favorite,
            EXISTS (SELECT 1 FROM content_saves s WHERE s.content_id = c.id AND s.creator_id = $2 AND s.kind = 'plus_tard') AS is_later,
            EXISTS (SELECT 1 FROM content_reposts rp WHERE rp.content_id = c.id AND rp.reposter_id = $2) AS reposted
     FROM content_items c
     JOIN creators cr ON cr.id = c.creator_id
     WHERE ${FEED_WHERE}
       AND ($3::uuid IS NULL OR c.id = $3)
       AND ($4::uuid[] IS NULL OR c.id = ANY($4::uuid[]))
     -- Toujours dans l'ordre de publication : les plus récentes d'abord.
     ORDER BY c.created_at DESC
     LIMIT 70`,
    [country, viewerId, contentId || null, contentId ? null : (Array.isArray(onlyIds) ? onlyIds : await feedIds(viewerId, country))]
  );
  for (const item of items) {
    // Le numéro n'est jamais envoyé : il sert seulement à savoir si le créateur est monétisé.
    item.creator_monetized = isMonetizedCreator(item.creator_country, item.creator_phone);
    delete item.creator_phone;
  }
  const premiumCreators = await premiumSet(items.map((i) => i.creator_id));
  // Contenu créé par intelligence artificielle : jamais rémunéré (l'argent revient à Eaji).
  for (const item of items) item.creator_earns = item.creator_monetized && premiumCreators.has(item.creator_id) && !item.ai_generated;
  const access = await money.accessMap(viewerId, items);
  for (const item of items) {
    const a = access.get(item.id);
    item.price = a.price;
    item.for_sale = a.forSale;
    item.locked = a.locked;
    // Contenu payant pas encore débloqué : le fichier n'est pas envoyé.
    item.fileUrl = a.locked ? null : await createDownloadUrl(item.storage_url).catch(() => null);
    if (!a.locked && item.light_key) item.lightUrl = await createDownloadUrl(item.light_key).catch(() => null); // données mobiles, réseau faible
    delete item.light_key;
    item.thumbUrl = item.thumb_key ? await createDownloadUrl(item.thumb_key).catch(() => null) : null;
    delete item.thumb_key;
    item.creator_photo = await createDownloadUrl(item.creator_photo_key).catch(() => null);
    delete item.storage_url;
    delete item.creator_photo_key;
  }
  return withMedia(items);
}

// Type de contenu choisi dans Découvrir (musique, PDF, livre…) ; les anciens types vont avec le plus proche.
const FEED_KINDS = { video_courte: ['video_courte'], video_longue: ['video_longue', 'telechargement'], film: ['film'], photo: ['photo'], publication: ['publication'], musique: ['musique', 'audio'],
  podcast: ['podcast'], livre: ['livre'], pdf: ['pdf'], powerpoint: ['powerpoint'] };
app.get('/api/feed', async (req, res) => {
  const viewerId = optionalViewerId(req);
  // Un pays (« Mon pays ») ou plusieurs pays choisis dans un continent : FR,BE,CD (80 au plus).
  const codes = [...new Set(String(req.query.country || '').split(',').filter((c) => /^[A-Z]{2}$/.test(c)))].slice(0, 80);
  const country = codes.length ? codes.join(',') : null;
  const types = Object.prototype.hasOwnProperty.call(FEED_KINDS, String(req.query.type)) ? FEED_KINDS[req.query.type] : null;
  const ofType = (list) => (types ? list.filter((i) => types.includes(i.content_type)) : list);
  const items = ofType(await engage.mergeRepostsIntoFeed(viewerId, await feedItems(viewerId, country, null, types ? await feedIds(viewerId, country, types) : undefined)));
  let following = [];
  if (viewerId) {
    following = (await db.all('SELECT followed_id FROM follows WHERE follower_id = $1', [viewerId])).map((r) => r.followed_id);
  }
  // Membres premium : beaucoup moins de publicité (une seule, discrète, en bas du fil).
  const viewerPremium = viewerId ? Boolean(await money.premiumUntil(viewerId)) : false;
  // Publicités ciblées : selon le pays et la ville du profil de la personne connectée (sinon le pays demandé).
  const where = viewerId ? await db.query('SELECT country_code, city FROM creators WHERE id = $1', [viewerId]).catch(() => null) : null;
  const ads = (await money.adsForFeed({ country: (where && where.country_code) || (codes.length === 1 ? codes[0] : null), city: where && where.city }).catch(() => [])).slice(0, viewerPremium ? 1 : 5);
  const popular = await popularIds(viewerId, country).catch(() => []);
  const missing = popular.filter((id) => !items.some((i) => i.id === id && !i.repost)); // trop anciennes pour le fil : ajoutées à part
  const popularItems = missing.length ? ofType(await feedItems(viewerId, country, null, missing).catch(() => [])) : [];
  res.json({ items, following, ads, viewerPremium, popular, popularItems });
});

// Une seule publication (ouverte depuis un partage dans Messages ou un lien Eaji).
app.get('/api/content/:id/item', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: 'Publication introuvable.' });
  const viewerId = optionalViewerId(req);
  const [item] = await feedItems(viewerId, null, req.params.id);
  if (!item) return res.status(404).json({ error: 'Cette publication n\'est plus disponible (supprimée ou réservée aux abonnés).' });
  const following = viewerId ? Boolean(await db.query('SELECT 1 FROM follows WHERE follower_id = $1 AND followed_id = $2', [viewerId, item.creator_id])) : false;
  res.json({ item, following });
});

// Partager une publication avec des comptes Eaji (message privé) ou des groupes.
app.post('/api/content/:id/share', requireAuth, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: 'Publication introuvable.' });
  const [item] = await feedItems(req.creatorId, null, req.params.id);
  if (!item) return res.status(404).json({ error: 'Publication introuvable.' });
  const ids = (v) => [...new Set((Array.isArray(v) ? v : []).map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)))];
  const creators = ids(req.body.toCreators).filter((id) => id !== req.creatorId);
  const groups = ids(req.body.toGroups);
  if (!creators.length && !groups.length) return res.status(400).json({ error: 'Choisis au moins une personne ou un groupe.' });
  if (creators.length + groups.length > 50) return res.status(400).json({ error: '50 destinataires au maximum.' });
  const text = String(req.body.text || '').trim().slice(0, 1000);
  const me = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
  let sent = 0, closed = 0;
  for (const to of creators) {
    if (await isBlockedBetween(req.creatorId, to)) continue;
    if (await messagesClosed(req.creatorId, to)) { closed++; continue; }
    const ok = await db.query(
      `INSERT INTO direct_messages (sender_id, recipient_id, text, shared_content_id)
       SELECT $1, id, $3, $4 FROM creators WHERE id = $2 AND account_status = 'actif' RETURNING id`,
      [req.creatorId, to, text, item.id]);
    if (ok) {
      sent++;
      await notify(to, 'message', `🔗 ${me.name} t'a partagé une publication : « ${String(item.title || '').slice(0, 60)} ».`, `dm:${req.creatorId}`,
        { title: me.name, body: `🔗 ${String(item.title || 'Publication').slice(0, 120)}` });
    }
  }
  for (const g of groups) {
    const member = await db.query('SELECT 1 FROM chat_group_members WHERE group_id = $1 AND creator_id = $2', [g, req.creatorId]);
    if (!member) continue;
    await db.query('INSERT INTO group_messages (group_id, sender_id, text, shared_content_id) VALUES ($1, $2, $3, $4)', [g, req.creatorId, text, item.id]);
    sent++;
  }
  if (!sent && closed) return res.status(403).json({ error: MESSAGES_OFF });
  // Partager = aussi publier sur son propre compte (republication), sauf sa propre publication.
  let reposted = false;
  if (sent && item.creator_id !== req.creatorId && req.body.repost !== false) {
    const r = await engage.repost(req.creatorId, item.id, null).catch(() => null);
    reposted = Boolean(r && r.repostId);
  }
  res.json({ sent, reposted });
});

// 6. Profil public d'un créateur : visible par tous, abonnés ou non, pour pouvoir s'abonner.
app.get('/api/creators/:id/public', async (req, res) => {
  const viewerId = optionalViewerId(req);
  const creator = await db.query(
    "SELECT * FROM creators WHERE id = $1 AND account_status = 'actif'", [req.params.id]
  );
  if (!creator || (await isBlockedBetween(viewerId, creator.id))) {
    return res.status(404).json({ error: 'Compte introuvable.' });
  }
  const followers = await db.query('SELECT COUNT(*)::int AS total FROM follows WHERE followed_id = $1', [creator.id]);
  const isFollowing = viewerId
    ? Boolean(await db.query('SELECT 1 FROM follows WHERE follower_id = $1 AND followed_id = $2', [viewerId, creator.id]))
    : false;
  const contents = await db.all(
    `SELECT id, title, content_type, created_at, duration_seconds, sale_price, creator_id, visibility_scope, storage_url, light_key, media_width, media_height, text_bg, allow_download, comments_off, thumb_key, (view_count + read_count) AS view_count,
            (SELECT COUNT(*)::int FROM content_reposts WHERE content_id = content_items.id) AS repost_count,
            (SELECT COUNT(*)::int FROM content_saves WHERE content_id = content_items.id AND kind = 'favori') AS favorite_count,
            $4::boolean AS creator_monetized,
            (SELECT COUNT(*) FROM content_likes WHERE content_id = content_items.id) AS like_count,
            (SELECT COUNT(*) FROM content_comments WHERE content_id = content_items.id) AS comment_count
     FROM content_items
     WHERE creator_id = $1 AND status = 'actif'
       AND (visibility_scope = 'public' OR $2::boolean OR creator_id = $3)
     ORDER BY created_at DESC LIMIT 50`,
    [creator.id, isFollowing, viewerId, isMonetizedCreator(creator.country_code, creator.phone)]
  );
  const creatorPremium = Boolean(await money.premiumUntil(creator.id));
  // En ligne / en direct : pour savoir si on peut lui écrire tout de suite.
  const liveNow = await db.query(
    "SELECT id FROM live_sessions WHERE creator_id = $1 AND status = 'en_cours' AND started_at > now() - interval '12 hours' ORDER BY started_at DESC LIMIT 1", [creator.id]).catch(() => null);
  res.json({
    online: isOnline(creator.last_seen_at),
    lastSeen: creator.last_seen_at || null,
    liveId: liveNow ? liveNow.id : null,
    monetized: isMonetizedCreator(creator.country_code, creator.phone),
    earns: isMonetizedCreator(creator.country_code, creator.phone) && creatorPremium,
    id: creator.id,
    name: creator.name,
    countryCode: creator.country_code,
    zone: creator.zone,
    primaryContentType: creator.primary_content_type,
    photoUrl: await createDownloadUrl(creator.photo_url).catch(() => null),
    subscriberCount: !creator.subscriber_count_hidden || viewerId === creator.id ? followers.total : null,
    followersListPublic: !creator.followers_hidden && !creator.subscriber_count_hidden,
    messagesOff: viewerId !== creator.id && Boolean(creator.messages_off_at) && await messagesClosed(viewerId, creator.id),
    callsOff: viewerId !== creator.id && Boolean(creator.calls_off_at) && await callsClosed(viewerId, creator.id),
    likesTotal: await likesReceived(creator.id),
    isFollowing,
    isMe: viewerId === creator.id,
    premium: creatorPremium,
    business: Boolean(await money.businessUntil(creator.id)),
    contents: await (async () => {
      // Les publications s'affichent comme dans le fil : photo, vidéo, musique ou document visibles
      // (sauf contenu payant pas encore débloqué).
      const access = await money.accessMap(viewerId, contents);
      const out = [];
      for (const c of contents) {
        const a = access.get(c.id);
        out.push({ id: c.id, title: c.title, content_type: c.content_type, created_at: c.created_at, visibility_scope: c.visibility_scope,
                   duration_seconds: c.duration_seconds, price: a.price, for_sale: a.forSale, locked: a.locked,
                   like_count: c.like_count, comment_count: c.comment_count, repost_count: c.repost_count, favorite_count: c.favorite_count, creator_monetized: c.creator_monetized, text_bg: c.text_bg, text_only: c.storage_url === '', allow_download: c.allow_download, comments_off: c.comments_off, creator_messages_off: Boolean(creator.messages_off_at),
                   view_count: Number(c.view_count) || 0, thumbUrl: c.thumb_key ? await createDownloadUrl(c.thumb_key).catch(() => null) : null,
                   creator_earns: Boolean(c.creator_monetized && creatorPremium),
                   fileUrl: a.locked ? null : await createDownloadUrl(c.storage_url).catch(() => null),
                   lightUrl: a.locked || !c.light_key ? undefined : await createDownloadUrl(c.light_key).catch(() => null) });
      }
      return withMedia(out);
    })(),
  });
});

// Une vue est comptée quand quelqu'un regarde/écoute/ouvre un contenu.
// Les vues du créateur sur ses propres contenus ne comptent pas.
app.post('/api/content/:id/view', async (req, res) => {
  let viewerId = null;
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token) { try { viewerId = verifySessionToken(token); } catch { /* visiteur non connecté */ } }
  // Une vue par personne (compte, sinon appareil/réseau) et par jour : relancer la vidéo
  // en boucle ne gonfle plus les vues. L'adresse IP n'est jamais gardée en clair.
  const viewerKey = viewerId ? `u:${viewerId}` : `ip:${crypto.createHash('sha256').update(`eaji-vue:${req.ip}`).digest('hex').slice(0, 32)}`;
  // Vue d'une republication : comptée pour la republication (au profit d'Eaji), jamais pour l'auteur.
  if (req.body && req.body.repostId) {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.json({ counted: false });
    return res.json({ counted: await engage.countRepostView(req.body.repostId, req.params.id, viewerKey, viewerId), viaRepost: true });
  }
  const fresh = await db.query(
    `INSERT INTO content_view_log (content_id, creator_id, viewer_key, device_key, net_key)
     SELECT id, creator_id, $2, $4, $5 FROM content_items WHERE id = $1 AND status = 'actif' AND creator_id IS DISTINCT FROM $3
     ON CONFLICT DO NOTHING RETURNING content_id`,
    [req.params.id, viewerKey, viewerId, req.deviceKey || null, req.netKey || null]);
  if (fresh) await db.query('UPDATE content_items SET view_count = view_count + 1 WHERE id = $1', [req.params.id]);
  res.json({ counted: Boolean(fresh) });
});

// Publication texte lue dans le fil : une lecture par personne et par jour, à part des vues rémunérées (affichage seulement).
app.post('/api/content/:id/read', async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.json({ counted: false });
  let viewerId = null;
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token) { try { viewerId = verifySessionToken(token); } catch { /* visiteur non connecté */ } }
  const viewerKey = viewerId ? `u:${viewerId}` : `ip:${crypto.createHash('sha256').update(`eaji-vue:${req.ip}`).digest('hex').slice(0, 32)}`;
  const read = await db.query(
    `INSERT INTO content_reads (content_id, viewer_key) SELECT id, $2 FROM content_items WHERE id = $1 AND status = 'actif' AND storage_url = '' AND creator_id IS DISTINCT FROM $3
     ON CONFLICT DO NOTHING RETURNING content_id`, [req.params.id, viewerKey, viewerId]);
  if (read) await db.query('UPDATE content_items SET read_count = read_count + 1 WHERE id = $1', [req.params.id]);
  res.json({ counted: Boolean(read) });
});

// J'aime reçus : chaque j'aime enregistré sur mes publications encore en ligne (une personne = un j'aime par publication).
async function likesReceived(creatorId) {
  const r = await db.query(
    `SELECT COUNT(*)::int AS n FROM content_likes l JOIN content_items c ON c.id = l.content_id
     WHERE c.creator_id = $1 AND c.status = 'actif'`, [creatorId]);
  return r ? r.n : 0;
}
// Qui a aimé mes publications (seulement moi le vois) : du plus récent au plus ancien, 50 par page (?before=date).
app.get('/api/creators/me/likes', requireAuth, async (req, res) => {
  const before = req.query.before && !Number.isNaN(Date.parse(req.query.before)) ? new Date(req.query.before) : null;
  const rows = await db.all(
    `SELECT l.created_at, l.creator_id, p.name, p.photo_url, c.id AS content_id, c.title, c.content_type
     FROM content_likes l JOIN content_items c ON c.id = l.content_id JOIN creators p ON p.id = l.creator_id
     WHERE c.creator_id = $1 AND c.status = 'actif' AND ($2::timestamptz IS NULL OR l.created_at < $2)
     ORDER BY l.created_at DESC LIMIT 51`, [req.creatorId, before]);
  const likes = await Promise.all(rows.slice(0, 50).map(async (r) => ({
    creatorId: r.creator_id, name: r.name, photoUrl: await createDownloadUrl(r.photo_url).catch(() => null),
    contentId: r.content_id, title: r.title, contentType: r.content_type, at: r.created_at,
  })));
  res.json({ total: await likesReceived(req.creatorId), likes, more: rows.length > 50 });
});

app.post('/api/content/:id/like', requireAuth, async (req, res) => {
  await db.query(
    `INSERT INTO content_likes (content_id, creator_id) VALUES ($1, $2)
     ON CONFLICT (content_id, creator_id) DO NOTHING`,
    [req.params.id, req.creatorId]
  );
  res.status(201).json({ liked: true });
});

app.delete('/api/content/:id/like', requireAuth, async (req, res) => {
  await db.query('DELETE FROM content_likes WHERE content_id = $1 AND creator_id = $2', [req.params.id, req.creatorId]);
  res.json({ liked: false });
});

// Commentaires : une image (ou un GIF), un vocal, ou une animation de la liste ci-dessous (même liste dans l'application).
const COMMENT_ANIMS = { rire: '😂', coeur: '❤️', feu: '🔥', bravo: '👏', fete: '🎉', danse: '💃', wow: '😮', pleure: '😭', force: '💪', pouce: '👍', etoile: '⭐', fusee: '🚀', roi: '👑', merci: '🙏', bisou: '😘', cent: '💯' };
const COMMENT_MEDIA_LABEL = { image: '📷 Image', audio: '🎤 Message vocal' };
async function commentMedia(c) {
  if (c.media_type === 'anim') c.media_anim = c.media_key;
  else if (c.media_type) c.media_url = await createDownloadUrl(c.media_key).catch(() => null);
  delete c.media_key;
  return c;
}
app.get('/api/content/:id/comments', async (req, res) => {
  // Connecté ou pas : la session sert seulement à savoir quels commentaires on a déjà aimés.
  const v = optionalViewerId(req);
  const me = /^[0-9a-f-]{36}$/i.test(String(v || '')) ? v : null;
  const post = await db.query('SELECT comments_off FROM content_items WHERE id = $1', [req.params.id]);
  if (post && post.comments_off) return res.json({ comments: [], closed: true });
  const comments = await db.all(
    `SELECT cc.id, cc.text, cc.created_at, cc.creator_id, cr.name AS creator_name, cc.parent_id, cc.media_type, cc.media_key, cc.media_seconds,
            (SELECT COUNT(*)::int FROM comment_likes l WHERE l.comment_id = cc.id) AS like_count,
            ($2::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM comment_likes l WHERE l.comment_id = cc.id AND l.creator_id = $2::uuid)) AS liked_by_me
     FROM content_comments cc JOIN creators cr ON cr.id = cc.creator_id
     WHERE cc.content_id = $1 ORDER BY cc.created_at ASC`,
    [req.params.id, me]
  );
  for (const c of comments) await commentMedia(c);
  res.json({ comments });
});

// « J'aime » sur un commentaire (ou une réponse).
app.post('/api/comments/:commentId/like', requireAuth, async (req, res) => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(req.params.commentId)) return res.status(404).json({ error: 'Commentaire introuvable.' });
  const cm = await db.query('SELECT id, creator_id FROM content_comments WHERE id = $1', [req.params.commentId]);
  if (!cm) return res.status(404).json({ error: 'Commentaire introuvable.' });
  await db.query('INSERT INTO comment_likes (comment_id, creator_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [cm.id, req.creatorId]);
  const n = await db.query('SELECT COUNT(*)::int AS n FROM comment_likes WHERE comment_id = $1', [cm.id]);
  res.status(201).json({ liked: true, likeCount: n ? n.n : 0 });
});
app.delete('/api/comments/:commentId/like', requireAuth, async (req, res) => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(req.params.commentId)) return res.status(404).json({ error: 'Commentaire introuvable.' });
  await db.query('DELETE FROM comment_likes WHERE comment_id = $1 AND creator_id = $2', [req.params.commentId, req.creatorId]);
  const n = await db.query('SELECT COUNT(*)::int AS n FROM comment_likes WHERE comment_id = $1', [req.params.commentId]);
  res.json({ liked: false, likeCount: n ? n.n : 0 });
});

app.post('/api/content/:id/comments', requireAuth, async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 5000);
  const media = { type: null, key: null, seconds: null };
  if (req.body.mediaType) {
    const type = String(req.body.mediaType), key = String(req.body.mediaKey || '');
    if (type === 'anim') {
      if (!Object.prototype.hasOwnProperty.call(COMMENT_ANIMS, key)) return res.status(400).json({ error: 'Animation inconnue.' });
    } else if (type === 'image' || type === 'audio') {
      const ok = type === 'image' ? /\.(jpe?g|png|gif|webp)$/i : /\.(webm|ogg|m4a|mp4|mp3|aac)$/i;
      // Le fichier doit avoir été envoyé par cette personne.
      if (!key.startsWith(`${req.creatorId}/`) || key.includes('..') || key.length > 300 || !ok.test(key)) return res.status(403).json({ error: 'Fichier non autorisé.' });
      // Une image passe la même vérification (nudité) que les publications, sur le téléphone, avant l'envoi.
      if (type === 'image' && req.body.safetyCheck !== 'ok') return res.status(400).json({ error: "Cette image n'a pas pu être vérifiée." });
    } else return res.status(400).json({ error: 'Type de commentaire inconnu.' });
    media.type = type; media.key = key;
    if (type === 'audio') media.seconds = Math.max(1, Math.min(120, Math.round(Number(req.body.mediaSeconds) || 1)));
  }
  if (!text && !media.type) return res.status(400).json({ error: 'Commentaire vide.' });
  const target = await db.query('SELECT creator_id, comments_off FROM content_items WHERE id = $1', [req.params.id]);
  if (!target) return res.status(404).json({ error: 'Contenu introuvable.' });
  if (target.comments_off) return res.status(403).json({ error: "L'auteur a désactivé les commentaires de cette publication." });
  if (await isBlockedBetween(req.creatorId, target.creator_id)) return res.status(403).json({ error: 'Tu ne peux pas commenter ce contenu.' });
  // Réponse à un commentaire : elle se range sous le commentaire principal (un seul niveau de réponses).
  let parentId = null, parent = null;
  if (req.body.parentId) {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (UUID_RE.test(String(req.body.parentId))) {
      parent = await db.query('SELECT id, parent_id, creator_id FROM content_comments WHERE id = $1 AND content_id = $2', [req.body.parentId, req.params.id]);
    }
    if (!parent) return res.status(404).json({ error: 'Ce commentaire n\'existe plus.' });
    if (await isBlockedBetween(req.creatorId, parent.creator_id)) return res.status(403).json({ error: 'Tu ne peux pas répondre à ce commentaire.' });
    parentId = parent.parent_id || parent.id;
  }
  const comment = await db.query(
    'INSERT INTO content_comments (content_id, creator_id, text, parent_id, media_type, media_key, media_seconds) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [req.params.id, req.creatorId, text, parentId, media.type, media.key, media.seconds]
  );
  if (parent && parent.creator_id !== req.creatorId) {
    const who = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]).catch(() => null);
    const name = (who && who.name) || 'Quelqu\'un';
    const extrait = text.slice(0, 80) || (media.type === 'anim' ? COMMENT_ANIMS[media.key] : COMMENT_MEDIA_LABEL[media.type]) || '';
    notify(parent.creator_id, 'commentaire', `💬 ${name} a répondu à ton commentaire : « ${extrait} »`, `post:${req.params.id}`,
      { from: req.creatorId, title: `💬 ${name}`, body: `A répondu à ton commentaire : ${extrait}` }).catch(() => {});
  }
  const mediaUrl = media.type && media.type !== 'anim' ? await createDownloadUrl(media.key).catch(() => null) : undefined;
  res.status(201).json({ commentId: comment.id, parentId, mediaUrl });
});

// Supprimer son propre commentaire (sans supprimer son compte).
app.delete('/api/content/:id/comments/:commentId', requireAuth, async (req, res) => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(req.params.id) || !UUID_RE.test(req.params.commentId)) return res.status(404).json({ error: 'Commentaire introuvable.' });
  const gone = await db.query(
    'DELETE FROM content_comments WHERE id = $1 AND content_id = $2 AND creator_id = $3 RETURNING id',
    [req.params.commentId, req.params.id, req.creatorId]
  );
  if (!gone) return res.status(404).json({ error: 'Commentaire introuvable.' });
  res.json({ deleted: true });
});

app.post('/api/creators/:id/follow', requireAuth, async (req, res) => {
  if (req.params.id === req.creatorId) {
    return res.status(400).json({ error: 'Tu ne peux pas t\'abonner à ton propre compte.' });
  }
  if (await isBlockedBetween(req.creatorId, req.params.id)) {
    return res.status(403).json({ error: 'Tu ne peux pas t\'abonner à ce compte.' });
  }
  await db.query(
    `INSERT INTO follows (follower_id, followed_id) VALUES ($1, $2)
     ON CONFLICT (follower_id, followed_id) DO NOTHING`,
    [req.creatorId, req.params.id]
  );
  const fan = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
  if (fan) notify(req.params.id, 'abonne', `👤 ${fan.name} s'est abonné(e) à toi.`, `creator:${req.creatorId}`);
  res.status(201).json({ following: true });
});

app.delete('/api/creators/:id/follow', requireAuth, async (req, res) => {
  await db.query('DELETE FROM follows WHERE follower_id = $1 AND followed_id = $2', [req.creatorId, req.params.id]);
  res.json({ following: false });
});

// Modification du profil : nom, photo, numéro de retrait, pays.
app.patch('/api/creators/me/profile', requireAuth, async (req, res) => {
  const { name, photoUrl, withdrawalPhone, countryCode, language, primaryContentType } = req.body;
  if (req.body.city !== undefined) {
    const city = cleanCity(req.body.city);
    if (!city) return res.status(400).json({ error: 'Indique ta ville.' });
    await db.query('UPDATE creators SET city = $1 WHERE id = $2', [city, req.creatorId]);
  }
  const giftCurrency = req.body.giftCurrency ? String(req.body.giftCurrency).toUpperCase() : null;
  if (giftCurrency && !isKnownCurrency(giftCurrency) && !isSupportedCurrency(giftCurrency)) return res.status(400).json({ error: 'Devise non prise en charge.' });
  if (countryCode && !isKnownCountry(countryCode)) return res.status(400).json({ error: 'Pays inconnu.' });
  if (name) {
    const cur = await db.query('SELECT name, verification_status FROM creators WHERE id = $1', [req.creatorId]);
    if (cur.verification_status === 'verifie' && String(name).trim() !== cur.name) {
      return res.status(400).json({ error: "Ton nom est vérifié avec ta pièce d'identité : contacte l'administrateur pour le changer." });
    }
  }
  if (photoUrl && (!String(photoUrl).startsWith(`${req.creatorId}/`) || String(photoUrl).includes('..'))) {
    return res.status(403).json({ error: 'Photo non autorisée.' });
  }
  // Retirer sa photo de profil (on revient à l'initiale du nom).
  if (req.body.removePhoto === true) await db.query('UPDATE creators SET photo_url = NULL WHERE id = $1', [req.creatorId]);
  // La zone suit toujours le pays.
  const newZone = countryCode ? zoneOf(countryCode) : null;
  if (newZone || primaryContentType) {
    await db.query(
      'UPDATE creators SET zone = COALESCE($1, zone), primary_content_type = COALESCE($2, primary_content_type) WHERE id = $3',
      [newZone, primaryContentType || null, req.creatorId]
    );
  }
  await db.query(
    `UPDATE creators SET
       name = COALESCE($1, name),
       photo_url = COALESCE($2, photo_url),
       withdrawal_phone = COALESCE($3, withdrawal_phone),
       country_code = COALESCE($4, country_code),
       language = COALESCE($5, language),
       gift_currency = COALESCE($6, gift_currency)
     WHERE id = $7`,
    [name, photoUrl, withdrawalPhone, countryCode ? String(countryCode).toUpperCase() : null, language, giftCurrency, req.creatorId]
  );
  res.json({ updated: true });
});

// Changer de numéro : confirmé par le mot de passe du compte. Le propriétaire est prévenu (cloche, téléphone, email).
app.post('/api/auth/change-phone', requireAuth, rateLimit('changenumero', 8, 15 * 60 * 1000, 'Trop d\'essais. Réessaie dans 15 minutes.', (req) => req.creatorId), async (req, res) => {
  const me = await db.query('SELECT phone, email, country_code, password_hash FROM creators WHERE id = $1', [req.creatorId]);
  if (!req.body.password) return res.status(400).json({ error: 'Écris ton mot de passe pour confirmer.' });
  if (!me || !(await bcrypt.compare(String(req.body.password), me.password_hash))) {
    await security.log('numero_refuse', 'alerte', { creatorId: req.creatorId, ip: req.ip, req, detail: 'Changement de numéro refusé : mot de passe faux' });
    return res.status(403).json({ code: 'mot_de_passe', error: 'Mot de passe incorrect.' });
  }
  const newPhone = extrasRoutes.normalizePhone(req.body.newPhone, me.country_code) || String(req.body.newPhone || '').replace(/[\s.()-]/g, '');
  if (!/^\+?\d{8,16}$/.test(newPhone)) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
  if (newPhone === me.phone) return res.status(400).json({ error: 'C\'est déjà ton numéro.' });
  const taken = (await extrasRoutes.findAccount(db, newPhone, me.country_code, { excludeId: req.creatorId })).creator;
  if (taken) return res.status(409).json({ error: 'Ce numéro est déjà utilisé par un autre compte.' });
  await db.query('UPDATE creators SET phone = $1 WHERE id = $2', [newPhone, req.creatorId]);
  const end = (p) => '•••' + String(p || '').slice(-4);
  await security.log('numero_change', 'info', { creatorId: req.creatorId, ip: req.ip, req, detail: `Numéro de téléphone changé avec le mot de passe (${end(me.phone)} → ${end(newPhone)})` });
  const warn = `Le numéro de téléphone de ton compte Eaji vient d'être changé (nouveau : ${end(newPhone)}). Si ce n'est pas toi, change ton mot de passe tout de suite et préviens l'équipe Eaji.`;
  notify(req.creatorId, 'securite', `📱 ${warn}`, 's-profil', { title: 'Numéro changé', body: `Nouveau numéro : ${end(newPhone)}` }).catch(() => {});
  if (me.email) trySendEmail(me.email, 'Eaji — ton numéro de téléphone a été changé', warn).catch(() => {});
  res.json({ updated: true, phone: newPhone });
});

// Ancienne façon (pages pas encore à jour) : un code de vérification
// est d'abord envoyé au NOUVEAU numéro, pour prouver qu'on le contrôle bien.
app.post('/api/auth/change-phone/request', requireAuth, async (req, res) => {
  const me0 = await db.query('SELECT country_code FROM creators WHERE id = $1', [req.creatorId]);
  const newPhone = extrasRoutes.normalizePhone(req.body.newPhone, me0 && me0.country_code) || String(req.body.newPhone || '').replace(/[\s.-]/g, '');
  if (newPhone.replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Numéro de téléphone invalide.' });
  const taken = (await extrasRoutes.findAccount(db, newPhone, me0 && me0.country_code, { excludeId: req.creatorId })).creator;
  if (taken) return res.status(409).json({ error: 'Ce numéro est déjà utilisé par un autre compte.' });
  const code = crypto.randomInt(100000, 999999).toString();
  const codeHash = await bcrypt.hash(code, 10);
  const request = await db.query(
    `INSERT INTO phone_change_requests (creator_id, new_phone, code_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '10 minutes') RETURNING id`,
    [req.creatorId, newPhone, codeHash]
  );
  // Le code part par SMS vers le nouveau numéro si Twilio est actif, sinon par email au titulaire du compte.
  const me = await db.query('SELECT email FROM creators WHERE id = $1', [req.creatorId]);
  const text = `Eaji — code pour confirmer ton nouveau numéro : ${code} (valable 10 minutes). Ne le donne à personne.`;
  if (SMS_PROVIDER_CONNECTED) {
    sendSmsReal(newPhone, text).catch((e) => console.error('Échec SMS changement de numéro :', e.message));
    return res.status(201).json({ requestId: request.id, message: 'Code envoyé par SMS au nouveau numéro.' });
  }
  if (await trySendEmail(me.email, 'Eaji — confirme ton nouveau numéro', text)) {
    return res.status(201).json({ requestId: request.id, message: 'Code envoyé par email.' });
  }
  res.status(201).json({ requestId: request.id, message: "L'email n'a pas pu partir. Ton code :", devCode: code });
});

app.post('/api/auth/change-phone/confirm', requireAuth, async (req, res) => {
  const { requestId, code } = req.body;
  const request = await db.query(
    'SELECT * FROM phone_change_requests WHERE id = $1 AND creator_id = $2 AND verified = FALSE',
    [requestId, req.creatorId]
  );
  if (!request || !(await bcrypt.compare(code, request.code_hash)) || new Date() > request.expires_at) {
    return res.status(400).json({ error: 'Code invalide ou expiré.' });
  }
  await db.query('UPDATE phone_change_requests SET verified = TRUE WHERE id = $1', [request.id]);
  await db.query('UPDATE creators SET phone = $1 WHERE id = $2', [request.new_phone, req.creatorId]);
  res.json({ updated: true });
});

// ==================== ESPACE PUBLICITAIRE (VENTES EN LIGNE) ====================

const AD_TIERS = {
  basique: { price: 5, currency: 'USD', articleLimit: 5, durationDays: 14 },
  standard: { price: 20, currency: 'USD', articleLimit: 30, durationDays: 30 },
  illimite: { price: 100, currency: 'USD', articleLimit: null, durationDays: 180 },
};

// Ancienne activation sans paiement : remplacée par le paiement en ligne (formules pub_basique / pub_standard / pub_illimite).
app.post('/api/ads/subscribe', requireAuth, (req, res, next) => {
  const plan = { essai: 'pub_essai', basique: 'pub_basique', standard: 'pub_standard', illimite: 'pub_illimite' }[req.body && req.body.tier];
  if (!plan) return res.status(400).json({ error: 'Formule inconnue.' });
  res.status(402).json({ code: 'paiement_requis', purpose: plan, error: "L'espace publicitaire se paie en ligne (mobile money, carte ou PayPal)." });
});
app.get('/api/ads/active', async (req, res) => {
  const listings = await db.all(
    `SELECT c.id, c.title, c.content_type, cr.name AS creator_name
     FROM ad_listings al
     JOIN ad_subscriptions a ON a.id = al.ad_subscription_id
     JOIN content_items c ON c.id = al.content_id
     JOIN creators cr ON cr.id = c.creator_id
     WHERE a.status = 'actif' AND a.ends_at > now()`
  );
  res.json({ listings });
});

// ==================== FINANCES — ADMINISTRATEUR PRINCIPAL UNIQUEMENT ====================
// Verrouillé en dur sur requireAdminPrincipal (pas requireAdminPermission) :
// aucun administrateur secondaire ne doit pouvoir accéder à cette route,
// même avec une permission accordée — conformément à la demande explicite.

app.get('/api/admin/finances', requireAdminPrincipal, async (req, res) => {
  const commissions = await db.all('SELECT * FROM admin_commissions ORDER BY created_at DESC LIMIT 100');
  const adRevenue = await db.all('SELECT * FROM ad_payments ORDER BY created_at DESC LIMIT 100');
  res.json({ commissions, adRevenue });
});

// Devises proposées par pays + devises internationales (seulement celles dont on connaît le taux).
app.get('/api/currencies', (req, res) => {
  res.json(currencyCatalog());
});

// ==================== ARGENT : PREMIUM, VENTES, CADEAUX, DONS, PUBLICITÉ, PORTEFEUILLE ====================
const kyc = kycRoutes.register({ app, db, requireAuth, requireAdminPermission, createDownloadUrl, isKnownCountry, notify });
// Rémunération par période d'abonnement Premium (règle interne : voir cycles-routes.js).
const cycles = cyclesRoutes.register({ app, db, requireAuth, requireAdminPrincipal, requireAdminPermission, notify, notifyAdmins, isMonetizedCreator, calculateMonthlyPayout });
const money = moneyRoutes.register({
  app, db, pool, requireAuth, requireAdminPrincipal, optionalViewerId, createDownloadUrl, convertFromUSD, isSupportedCurrency, notify,
  isIdentityVerified: kyc.isVerified, bcrypt, notifyAdmins, cycles, walletOpen: (req) => pin.unlocked(req), rateLimit, isLeader: leader.isLeader,
});
supportRoutes.register({ app, db, requireAuth, requireAdminPermission, notify, notifyAdmins, createDownloadUrl,
  agentReply: (threadId, creatorId) => (agentRef ? agentRef.replyInThread(threadId, creatorId) : Promise.resolve()) });
// « Annoncer sur Eaji » : page publique pour les entreprises (chiffres d'audience, essai, contact).
advertiseRoutes.register({ app, db, requireAdminPrincipal, requireAdminPermission, optionalViewerId, rateLimit, notifyAdmins, M: require('./monetization') });
// 🤝 Parrainage : un lien par compte, qui ouvre le Play Store ; classement dans le tableau de bord.
const parrainage = require('./parrainage-routes').register({ app, db, requireAuth, requireAdmin, requireAdminPrincipal, rateLimit, notify, notifyAdmins, isLeader: leader.isLeader });
// Lecteur de musique : paroles des chansons (écrites par le créateur ou automatiques).
const music = musicRoutes.register({ app, db, requireAuth, optionalViewerId });
securityRoutes.register({ app, db, requireAdminPermission, security, notify });
const chat = chatRoutes.register({ app, db, requireAuth, createDownloadUrl, isBlockedBetween, messagesClosed, MESSAGES_OFF, notify, groupsOpen: (req) => pin.groupsOpen(req), invited: (id) => appels.invited(id) });
const appels = appelsRoutes.register({ app, db, requireAuth, rateLimit, isBlockedBetween, callsClosed, push, fcm, maxPeople: chatRoutes.MAX_CALL_PARTICIPANTS });
const watch = watchRoutes.register({ app, db, requireAdminPermission, requireAdminPrincipal, createDownloadUrl, STORAGE_CONNECTED });
statusRoutes.register({ app, db, requireAuth, createDownloadUrl, isBlockedBetween, messagesClosed, MESSAGES_OFF, notify, STORAGE_CONNECTED, watch });
const engage = engageRoutes.register({ app, db, requireAuth, requireAdminPrincipal, optionalViewerId, verifySessionToken, signSessionToken, notify, feedItems, security,
  createSession: (id, rq) => sessions.createSession(id, rq).catch(() => null) });
// 🌐 Zando : vendeurs et livreurs ; recherche dans les messages.
const promo = promoRoutes.create({ db });
require('./zando-routes').register({ app, db, pool, promo, requireAuth, requireAdminPermission, createDownloadUrl, isKnownCountry, isBlockedBetween, notify, notifyAdmins, rateLimit,
  convertFromUSD, isSupportedCurrency, walletOpen: (req) => pin.unlocked(req), transfersEnabled: moneyRoutes.TRANSFERS_ENABLED, watch });
// 🤝 Entrepreneurs : porteurs de projet et bailleurs.
projetsRoutes.register({ app, db, pool, requireAuth, requireAdminPermission, createDownloadUrl, isKnownCountry, isBlockedBetween, notify, notifyAdmins, rateLimit,
  convertFromUSD, isSupportedCurrency, walletOpen: (req) => pin.unlocked(req), transfersEnabled: moneyRoutes.TRANSFERS_ENABLED, watch, promo });
// 🚀 Sponsoriser un article, un projet ou une cagnotte (budget à part).
promoRoutes.register({ app, db, promo, requireAuth, requireAdminPrincipal, isKnownCountry, notify, rateLimit, googlePrices: require('./google-play').PRICES });
require('./messages-recherche').register({ app, db, requireAuth, rateLimit, groupsOpen: (req) => pin.groupsOpen(req) });
push.registerRoutes({ app, requireAuth, requireAdmin });
fcm.registerRoutes({ app, requireAuth, rateLimit });
extrasRoutes.register({
  app, db, bcrypt, requireAuth, requireAdminPrincipal, requireAdminPermission, optionalViewerId, createDownloadUrl, isMonetizedCreator,
  trySendEmail, sendSms: SMS_PROVIDER_CONNECTED ? sendSmsReal : null, notify,
  notifyAdmins, rateLimit, getSecret: () => SESSION_SECRET,
});
accessRoutes.register({ app, db, bcrypt, requireAuth, rateLimit, findAccount: extrasRoutes.findAccount, trySendEmail, notify, security,
  sealTemp: extrasRoutes.sealTemp, openTemp: extrasRoutes.openTemp, rateLimitPhone, getSecret: () => SESSION_SECRET, signSessionToken, sessions, empreinte,
  sendSms: SMS_PROVIDER_CONNECTED ? sendSmsReal : null, notifyAdmins,
  whatsapp, normalizePhone: extrasRoutes.normalizePhone, dialable: extrasRoutes.dialable, adminWhatsapp: extrasRoutes.ADMIN_WHATSAPP, getFirebase: () => firebase });
const thumbs = videoThumbs.register({ db, createDownloadUrl, uploadThroughServer, buildStorageKey });
require('./nudite').register({ app, rateLimit });
if (STORAGE_CONNECTED) videoLegere.start({ db, isLeader: leader.isLeader, createDownloadUrl, uploadThroughServer, buildStorageKey,
  firstMs: Number(process.env.EAJI_LEGERES_DEBUT_MS) || undefined, everyMs: Number(process.env.EAJI_LEGERES_TOUTES_MS) || undefined });
downloadRoutes.register({ app, db, feedItems, optionalViewerId, createDownloadUrl, uploadThroughServer, buildStorageKey, rateLimit });
setTimeout(() => thumbs.available(), 3000); // vérifie ffmpeg une fois, peu après le démarrage
app.get('/api/apercu/status', (req, res) => res.json({ ffmpeg: thumbs.available() }));
publicPages.register({ app, db, createDownloadUrl, rateLimit, accessMap: (v, items) => money.accessMap(v, items), thumbs });
const agent = agentRoutes.register({ app, db, security, notify, notifyAdmins, requireAuth, requireAdmin, requireAdminPrincipal, optionalViewerId,
  decodeToken: decodeSessionToken, isLeader: leader.isLeader, rateLimit, createDownloadUrl, frames: videoThumbs.rawFrames,
  businessUntil: (id) => money.businessUntil(id), MONTAGE_PLANS: require('./monetization').MONTAGE_PLANS, uploadThroughServer, buildStorageKey });
agentRef = agent;
agentGuard = agent.guard();
backupRoutes.register({ app, db, pool, bcrypt, requireAdminPrincipal, rateLimit });
require('./sauvegarde-auto').register({ app, db, pool, bcrypt, requireAdminPrincipal, rateLimit, notifyAdmins, isLeader: leader.isLeader, getSecret: () => SESSION_SECRET,
  STORAGE_CONNECTED, uploadThroughServer, createDownloadUrl });
creatorTools.register({ app, db, requireAuth, optionalViewerId, feedItems, rateLimit });
accountClose.register({ app, db, pool, bcrypt, requireAuth, rateLimit, notify, deleteCreatorAccount, deleteCreatorFiles, isLeader: leader.isLeader });
const adminSecure = adminAuth.register({ app, db, bcrypt, requireAdminPrincipal, trySendEmail, maskEmail, signSessionToken, security, rateLimit,
  smsConnected: SMS_PROVIDER_CONNECTED, sendSms: (to, text) => sendSmsReal(to, text) });
liveRoutes.register({ app, db, requireAuth, optionalViewerId, createDownloadUrl, isBlockedBetween, isMonetizedCreator,
  isPremium: async (id) => (await premiumSet([id])).has(id) });

// Prix de vente d'un contenu (réservé aux membres premium). null = pas à vendre.
async function parseSalePrice(raw, creatorId) {
  if (raw === undefined) return { skip: true };
  if (raw === null || raw === '' || Number(raw) === 0) return { value: null };
  const price = round2(raw);
  if (!(price >= SALE_PRICE_MIN && price <= SALE_PRICE_MAX)) {
    return { error: `Le prix doit être entre ${SALE_PRICE_MIN} $ et ${SALE_PRICE_MAX} $.` };
  }
  if (!(await monetizationOf(creatorId)).monetized) {
    return { error: "La vente de contenus n'est pas disponible dans ton pays." };
  }
  if (!(await money.premiumUntil(creatorId))) {
    return { error: 'Vendre tes contenus est réservé aux membres premium.' };
  }
  return { value: price };
}

// ==================== MES PUBLICATIONS (point 8) ====================

app.get('/api/my/content', requireAuth, async (req, res) => {
  const items = await db.all(
    `SELECT c.id, c.title, c.content_type, c.visibility_scope, c.created_at, (c.view_count + c.read_count) AS view_count, c.duration_seconds, c.sale_price, c.ai_generated,
            c.text_bg, (c.storage_url = '') AS text_only, (c.thumb_key IS NOT NULL) AS has_thumb, c.storage_url, c.media_width, c.media_height, c.allow_download, c.comments_off,
            (SELECT COUNT(*)::int FROM content_access WHERE content_id = c.id) AS sales_count,
            (SELECT COUNT(*)::int FROM content_likes WHERE content_id = c.id) AS like_count
     FROM content_items c WHERE c.creator_id = $1 AND c.status = 'actif' ORDER BY c.created_at DESC`,
    [req.creatorId]
  );
  // Vidéos sans image d'aperçu (publiées avant) : l'appli de l'auteur la prépare (5 à la fois).
  let toPrepare = 0;
  for (const c of items) {
    if (!c.has_thumb && ['video_courte', 'video_longue', 'film', 'telechargement'].includes(c.content_type) && c.storage_url && toPrepare < 5) {
      c.file_url = await createDownloadUrl(c.storage_url).catch(() => null);
      if (c.file_url) toPrepare += 1;
    }
    delete c.storage_url;
  }
  res.json({ items });
});

app.patch('/api/my/content/:id', requireAuth, async (req, res) => {
  const title = req.body.title !== undefined ? String(req.body.title).trim() : null;
  const scope = req.body.visibilityScope;
  if (title === '') return res.status(400).json({ error: 'Le titre ne peut pas être vide.' });
  if (title && textTooLong(title, 'publication')) return res.status(400).json({ error: textTooLong(title, 'publication') });
  if (scope && !['public', 'abonnes'].includes(scope)) return res.status(400).json({ error: 'Visibilité inconnue.' });
  const sale = await parseSalePrice(req.body.salePrice, req.creatorId);
  if (sale.error) return res.status(400).json({ error: sale.error });
  // Publication texte : pas de prix ; le fond peut être changé.
  const own = await db.query("SELECT storage_url = '' AS text_only FROM content_items WHERE id = $1 AND creator_id = $2 AND status = 'actif'", [req.params.id, req.creatorId]);
  if (own && own.text_only) {
    if (!sale.skip && sale.value) return res.status(400).json({ error: 'Une publication texte ne peut pas être vendue.' });
    if (req.body.textBg !== undefined) await db.query('UPDATE content_items SET text_bg = $2 WHERE id = $1', [req.params.id, textBgOf(req.body.textBg)]);
    // Texte ou fond changé : l'ancienne image d'aperçu n'est plus juste (l'appli en refait une).
    if (title || req.body.textBg !== undefined) await db.query('UPDATE content_items SET thumb_key = NULL WHERE id = $1', [req.params.id]);
  }
  const updated = await db.query(
    `UPDATE content_items SET title = COALESCE($1, title), visibility_scope = COALESCE($2, visibility_scope), edited_at = now(),
            sale_price = CASE WHEN $5::boolean THEN sale_price ELSE $6::numeric END,
            allow_download = COALESCE($7::boolean, allow_download),
            comments_off = COALESCE(NOT $8::boolean, comments_off)
     WHERE id = $3 AND creator_id = $4 AND status = 'actif' RETURNING id`,
    [title, scope || null, req.params.id, req.creatorId, Boolean(sale.skip), sale.skip ? null : sale.value,
     typeof req.body.allowDownload === 'boolean' ? req.body.allowDownload : null,
     typeof req.body.allowComments === 'boolean' ? req.body.allowComments : null]
  );
  if (!updated) return res.status(404).json({ error: 'Publication introuvable.' });
  res.json({ updated: true });
});

app.delete('/api/my/content/:id', requireAuth, async (req, res) => {
  const removed = await db.query(
    "UPDATE content_items SET status = 'retire' WHERE id = $1 AND creator_id = $2 AND status = 'actif' RETURNING id",
    [req.params.id, req.creatorId]
  );
  if (!removed) return res.status(404).json({ error: 'Publication introuvable.' });
  res.json({ deleted: true });
});

// ==================== ABONNÉS ET BLOCAGES (point 9) ====================

// Pages de 50 (?offset=) : la liste complète ne se charge jamais d'un coup ; « total » donne le nombre.
function followersPage(req) {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  return { limit, offset: Math.max(0, Number(req.query.offset) || 0) };
}
app.get('/api/creators/me/followers', requireAuth, async (req, res) => {
  const { limit, offset } = followersPage(req);
  const total = await db.query('SELECT COUNT(*)::int AS n FROM follows WHERE followed_id = $1', [req.creatorId]);
  const followers = await db.all(
    `SELECT cr.id, cr.name, cr.country_code, cr.photo_url,
            EXISTS (SELECT 1 FROM follows x WHERE x.follower_id = $1 AND x.followed_id = cr.id) AS following
     FROM follows f JOIN creators cr ON cr.id = f.follower_id
     WHERE f.followed_id = $1 ORDER BY f.created_at DESC LIMIT $2 OFFSET $3`,
    [req.creatorId, limit, offset]
  );
  for (const f of followers) { f.photoUrl = await createDownloadUrl(f.photo_url).catch(() => null); delete f.photo_url; }
  res.json({ followers, total: total.n, offset });
});

// Abonnés d'un compte, un par un : visibles par toute personne connectée, sauf si ce compte a fermé sa liste dans son profil.
app.get('/api/creators/:id/followers', requireAuth, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const viewerId = req.creatorId;
  const creator = await db.query("SELECT id, followers_hidden OR subscriber_count_hidden AS closed FROM creators WHERE id = $1 AND account_status = 'actif'", [req.params.id]);
  if (!creator || await isBlockedBetween(viewerId, creator.id)) return res.status(404).json({ error: 'Compte introuvable.' });
  if (creator.closed && viewerId !== creator.id) return res.status(403).json({ error: 'Ce créateur garde la liste de ses abonnés privée.' });
  const { limit, offset } = followersPage(req);
  // Une personne bloquée (dans un sens ou dans l'autre) n'apparaît pas.
  const shown = `f.followed_id = $1 AND cr.account_status = 'actif'
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = cr.id AND b.blocked_id = $2) OR (b.blocker_id = $2 AND b.blocked_id = cr.id))`;
  const total = await db.query(`SELECT COUNT(*)::int AS n FROM follows f JOIN creators cr ON cr.id = f.follower_id WHERE ${shown}`, [creator.id, viewerId]);
  const followers = await db.all(
    `SELECT cr.id, cr.name, cr.country_code, cr.photo_url, EXISTS (SELECT 1 FROM follows x WHERE x.follower_id = $2 AND x.followed_id = cr.id) AS following
     FROM follows f JOIN creators cr ON cr.id = f.follower_id WHERE ${shown} ORDER BY f.created_at DESC LIMIT $3 OFFSET $4`, [creator.id, viewerId, limit, offset]);
  for (const f of followers) { f.photoUrl = await createDownloadUrl(f.photo_url).catch(() => null); delete f.photo_url; }
  res.json({ followers, total: total.n, offset });
});

app.delete('/api/creators/me/followers/:id', requireAuth, async (req, res) => {
  await db.query('DELETE FROM follows WHERE follower_id = $1 AND followed_id = $2', [req.params.id, req.creatorId]);
  res.json({ removed: true });
});

app.get('/api/creators/me/blocks', requireAuth, async (req, res) => {
  const blocked = await db.all(
    `SELECT cr.id, cr.name FROM blocks b JOIN creators cr ON cr.id = b.blocked_id
     WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`,
    [req.creatorId]
  );
  res.json({ blocked });
});

app.post('/api/creators/me/blocks/:id', requireAuth, async (req, res) => {
  if (req.params.id === req.creatorId) return res.status(400).json({ error: 'Tu ne peux pas te bloquer toi-même.' });
  await db.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.creatorId, req.params.id]);
  // Bloquer retire aussi l'abonnement dans les deux sens.
  await db.query(
    'DELETE FROM follows WHERE (follower_id = $1 AND followed_id = $2) OR (follower_id = $2 AND followed_id = $1)',
    [req.creatorId, req.params.id]
  );
  res.status(201).json({ blocked: true });
});

app.delete('/api/creators/me/blocks/:id', requireAuth, async (req, res) => {
  await db.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [req.creatorId, req.params.id]);
  res.json({ unblocked: true });
});

// ==================== MODE DE RETRAIT (point 9) ====================

app.get('/api/creators/me/payout-account', requireAuth, async (req, res) => {
  const account = await db.query(
    'SELECT provider, aggregator, external_account_id, status FROM payout_accounts WHERE creator_id = $1 ORDER BY created_at DESC LIMIT 1',
    [req.creatorId]
  );
  res.json({ account: account || null });
});

app.put('/api/creators/me/payout-account', requireAuth, async (req, res) => {
  const { method, operator, accountNumber } = req.body;
  if (!['mobile_money', 'virement'].includes(method)) return res.status(400).json({ error: 'Choisis un mode de retrait.' });
  if (!accountNumber || String(accountNumber).trim().length < 6) return res.status(400).json({ error: 'Numéro ou compte de retrait invalide.' });
  const provider = method === 'mobile_money' ? 'mobile_money' : 'manual_review';
  // Sécurité : un changement de numéro de retrait est noté (retraits en attente 24 h, « Ce n'est pas moi » possible).
  const before = await db.query('SELECT provider, aggregator, external_account_id FROM payout_accounts WHERE creator_id = $1 ORDER BY created_at DESC LIMIT 1', [req.creatorId]);
  const changed = Boolean(before && before.external_account_id !== String(accountNumber).trim());
  await db.query('DELETE FROM payout_accounts WHERE creator_id = $1', [req.creatorId]);
  await db.query(
    'INSERT INTO payout_accounts (creator_id, provider, aggregator, external_account_id) VALUES ($1, $2, $3, $4)',
    [req.creatorId, provider, method === 'mobile_money' ? (operator || null) : 'virement_bancaire', String(accountNumber).trim()]
  );
  if (method === 'mobile_money') {
    await db.query('UPDATE creators SET withdrawal_phone = $1 WHERE id = $2', [String(accountNumber).trim(), req.creatorId]);
  }
  if (changed) {
    // Plusieurs changements de suite : on garde le tout premier ancien numéro (celui qui reviendra en cas d'annulation).
    await db.query(
      `INSERT INTO payout_changes (creator_id, old_provider, old_aggregator, old_account, new_account, device_key, session_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [req.creatorId, before.provider, before.aggregator, before.external_account_id, String(accountNumber).trim(), req.deviceKey || null, req.sessionId || null]).catch(() => {});
    const last4 = String(accountNumber).trim().slice(-4);
    await notify(req.creatorId, 'securite', `🔐 Ton numéro de retrait vient d'être changé (nouveau : •••${last4}). Pour ta sécurité, les retraits sont mis en attente 24 h. Ce n'est pas toi ? Va dans Paiements et appuie sur « Ce n'est pas moi » : l'ancien numéro revient.`, 's-paiements',
      { title: 'Sécurité Eaji : numéro de retrait changé', body: 'Ce n\'est pas toi ? Ouvre Paiements → « Ce n\'est pas moi ».' });
  }
  res.json({ saved: true, ...(changed ? { holdHours: Number(process.env.EAJI_RETRAIT_ATTENTE_HEURES) || 24 } : {}) });
});

// ==================== APPELS AUDIO / VIDÉO ====================
// Les deux téléphones se parlent directement (WebRTC). Le serveur ne fait que la mise en
// relation : il transmet « l'offre » de l'appelant et « la réponse » de l'appelé.

// Serveurs qui aident les téléphones à se trouver sur internet. Un serveur TURN (relais)
// rend les appels fiables sur tous les réseaux mobiles : à ajouter via les variables
// TURN_URL, TURN_USERNAME, TURN_CREDENTIAL sur Railway.
// Relais TURN : indispensable quand les deux téléphones sont derrière des réseaux mobiles stricts
// (très courant en Afrique) — sans lui, l'appel ou le live « se connecte » mais ne passe pas.
//   1) Cloudflare (gratuit jusqu'à 1 000 Go) : CF_TURN_KEY_ID + CF_TURN_KEY_API_TOKEN
//   2) Metered : METERED_APP (nom de l'application) + METERED_API_KEY
//   3) Serveur TURN à soi : TURN_URL + TURN_USERNAME + TURN_CREDENTIAL
let turnCache = null;
function turnProvider() {
  if (process.env.CF_TURN_KEY_ID && process.env.CF_TURN_KEY_API_TOKEN) return 'cloudflare';
  if ((process.env.METERED_APP || process.env.METERED_BASE_URL) && process.env.METERED_API_KEY) return 'metered';
  if (process.env.TURN_URL) return 'serveur';
  return null;
}
async function turnServers() {
  if (turnCache && turnCache.exp > Date.now()) return turnCache.servers;
  const provider = turnProvider();
  let servers = [];
  try {
    if (provider === 'cloudflare') {
      const base = (process.env.CF_TURN_BASE_URL || 'https://rtc.live.cloudflare.com').replace(/\/$/, '');
      const r = await fetch(`${base}/v1/turn/keys/${encodeURIComponent(process.env.CF_TURN_KEY_ID)}/credentials/generate-ice-servers`, {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.CF_TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }), signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      servers = (d.iceServers || []).map((x) => ({ ...x, urls: [].concat(x.urls).filter((u) => !/:53(\?|$)/.test(u)) })); // port 53 : bloqué par les navigateurs
    } else if (provider === 'metered') {
      const base = process.env.METERED_BASE_URL || `https://${process.env.METERED_APP}.metered.live`;
      const r = await fetch(`${base.replace(/\/$/, '')}/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`, { signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      servers = Array.isArray(d) ? d : [];
    } else if (provider === 'serveur') {
      servers = [{ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL }];
    }
  } catch (e) {
    console.warn('[Eaji] Relais TURN indisponible :', e.message);
    servers = [];
  }
  const relay = servers.some((x) => [].concat(x.urls).some((u) => /^turns?:/.test(u)));
  // Identifiants valables 24 h chez Cloudflare : on les garde 12 h (5 min si l'appel a échoué).
  turnCache = { servers, exp: Date.now() + (relay ? 12 * 3600 * 1000 : 5 * 60 * 1000) };
  return servers;
}
app.get('/api/calls/ice-config', requireAuth, async (req, res) => {
  const turn = await turnServers();
  const relay = turn.some((x) => [].concat(x.urls).some((u) => /^turns?:/.test(u)));
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }, ...turn];
  res.json({ iceServers, relay });
});

// État des services branchés (tableau de bord de l'administrateur principal).
app.get('/api/admin/system-status', requireAdminPrincipal, async (req, res) => {
  const turn = await turnServers();
  res.json({
    turn: { provider: turnProvider(), working: turn.some((x) => [].concat(x.urls).some((u) => /^turns?:/.test(u))) },
    pawapay: Boolean(process.env.PAWAPAY_TOKEN), pawapayLive: process.env.PAWAPAY_ENV === 'production',
    paypal: Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_SECRET), paypalLive: process.env.PAYPAL_ENV === 'production',
    sms: SMS_PROVIDER_CONNECTED, firebase: firebase.enabled(), firebaseMax: Math.max(0, Number(process.env.FIREBASE_SMS_MAX_PER_DAY || 10)), firebaseState: await firebase.state(), storage: STORAGE_CONNECTED, email: Boolean(process.env.GMAIL_USER || process.env.RESEND_API_KEY || process.env.BREVO_API_KEY),
    push: true, // clés de notification créées automatiquement
  });
});

// Bouton « Tester un SMS » du tableau de bord : le résultat est gardé comme vrai état des SMS.
app.post('/api/admin/sms-test', requireAdminPrincipal, async (req, res) => { if (req.body && req.body.ok === true) await firebase.noteOk(); res.json({ state: await firebase.state() }); });

app.post('/api/calls', requireAuth, async (req, res) => {
  const { calleeId, kind, offer } = req.body;
  if (!['audio', 'video'].includes(kind) || !offer) return res.status(400).json({ error: 'Appel invalide.' });
  if (calleeId === req.creatorId) return res.status(400).json({ error: 'Tu ne peux pas t\'appeler toi-même.' });
  const callee = await db.query("SELECT id FROM creators WHERE id = $1 AND account_status = 'actif'", [calleeId]);
  if (!callee) return res.status(404).json({ error: 'Compte introuvable.' });
  if (await isBlockedBetween(req.creatorId, calleeId)) return res.status(403).json({ error: 'Tu ne peux pas appeler ce compte.' });
  if (!projetsRoutes.espaceOf(req.body.space) && await callsClosed(req.creatorId, calleeId)) return res.status(403).json({ error: CALLS_OFF });
  // Un ancien appel resté « en sonnerie » est considéré comme manqué.
  await db.query(
    "UPDATE calls SET status = 'missed', updated_at = now() WHERE status = 'ringing' AND created_at < now() - interval '60 seconds'"
  );
  const call = await db.query(
    'INSERT INTO calls (caller_id, callee_id, kind, offer_sdp, space) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [req.creatorId, calleeId, kind, String(offer), projetsRoutes.espaceOf(req.body.space)]
  );
  const caller = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
  push.sendTo(calleeId, { kind: 'appel', urgent: true, ttl: 60, tag: `call:${call.id}`, link: `dm:${req.creatorId}`,
    title: kind === 'video' ? '🎥 Appel vidéo entrant' : '📞 Appel entrant', body: `${caller ? caller.name : 'Quelqu\'un'} t'appelle sur Eaji. Touche pour répondre.` });
  const ce = await db.query('SELECT last_seen_at FROM creators WHERE id = $1', [calleeId]);
  res.status(201).json({ callId: call.id, calleeOnline: isOnline(ce && ce.last_seen_at) });
});

// L'appelé demande régulièrement s'il a un appel entrant.
app.get('/api/calls/incoming', requireAuth, async (req, res) => {
  const call = await db.query(
    `SELECT c.id, c.kind, c.offer_sdp, cr.name AS caller_name, c.caller_id, c.conf_id
     FROM calls c JOIN creators cr ON cr.id = c.caller_id
     WHERE c.callee_id = $1 AND c.status = 'ringing' AND c.created_at > now() - interval '60 seconds'
     ORDER BY c.created_at DESC LIMIT 1`,
    [req.creatorId]
  );
  // L'appel est arrivé sur le téléphone de l'appelé : l'appelant voit « Ça sonne ».
  if (call) await db.query('UPDATE calls SET delivered_at = COALESCE(delivered_at, now()) WHERE id = $1', [call.id]);
  // Appel à plusieurs : qui d'autre est déjà dans la communication.
  if (call && call.conf_id) call.with_names = (await appels.present(call.conf_id, call.caller_id)).map((p) => p.name).slice(0, 7);
  res.json({ call: call || null });
});

// Journal des appels : entrants, sortants, manqués, refusés, avec leur durée.
// ?space=groups : seulement les appels avec les contacts du téléphone (affichés dans « 👥 Groupes », code secret si protégés) ;
// sinon : tous les autres appels (partie « 📞 Appels »). Les appels avec les contacts ne sortent jamais de Groupes.
app.get('/api/calls/history', requireAuth, async (req, res) => {
  const groupsSpace = req.query.space === 'groups', space = projetsRoutes.espaceOf(req.query.space);
  if (groupsSpace && !(await pin.groupsOpen(req))) {
    return res.status(423).json({ code: 'pin_requis', what: 'groupes', error: 'Tes groupes sont protégés : entre ton code secret.' });
  }
  const rows = await db.all(
    `SELECT c.id, c.kind, c.status, c.created_at, c.answered_at, c.ended_at, c.caller_id = $1 AS outgoing,
            o.id AS other_id, o.name AS other_name, o.photo_url AS other_photo
     FROM calls c JOIN creators o ON o.id = CASE WHEN c.caller_id = $1 THEN c.callee_id ELSE c.caller_id END
     WHERE (c.caller_id = $1 OR c.callee_id = $1) AND c.created_at > now() - interval '90 days' AND c.space IS NOT DISTINCT FROM $3
       AND ($3::text IS NOT NULL OR EXISTS (SELECT 1 FROM phone_contacts pc WHERE pc.owner_id = $1 AND pc.contact_id = o.id) = $2)
     ORDER BY c.created_at DESC LIMIT 100`, [req.creatorId, groupsSpace, space]);
  const calls = [];
  for (const r of rows) {
    const ringingOld = r.status === 'ringing' && Date.now() - new Date(r.created_at).getTime() > 60000;
    const status = ringingOld ? 'missed' : r.status;
    const end = r.ended_at ? new Date(r.ended_at) : (status === 'accepted' ? new Date() : null);
    calls.push({ id: r.id, kind: r.kind, outgoing: r.outgoing, at: r.created_at, otherId: r.other_id, otherName: r.other_name,
      otherPhotoUrl: await createDownloadUrl(r.other_photo).catch(() => null),
      // manque = appel entrant sans réponse ; sans_reponse = appel sortant sans réponse
      result: r.answered_at ? (status === 'accepted' ? 'en_cours' : 'repondu') : status === 'rejected' ? 'refuse' : status === 'ringing' ? 'sonne' : (r.outgoing ? 'sans_reponse' : 'manque'),
      durationSeconds: r.answered_at && end ? Math.max(0, Math.round((end - new Date(r.answered_at)) / 1000)) : 0 });
  }
  res.json({ calls });
});
app.get('/api/calls/:id', requireAuth, async (req, res) => {
  const call = await db.query(
    `SELECT id, status, kind, answer_sdp, caller_id, callee_id, created_at, answered_at, delivered_at IS NOT NULL AS delivered,
            restart_seq, restart_offer, restart_answer, restart_wanted, conf_id,
            CASE WHEN caller_id = $2 THEN callee_ice ELSE caller_ice END AS ice FROM calls WHERE id = $1 AND (caller_id = $2 OR callee_id = $2)`,
    [req.params.id, req.creatorId]
  );
  if (!call) return res.status(404).json({ error: 'Appel introuvable.' });
  if (call.status === 'ringing' && Date.now() - new Date(call.created_at).getTime() > 60000) {
    await db.query("UPDATE calls SET status = 'missed', updated_at = now() WHERE id = $1", [call.id]);
    call.status = 'missed';
  }
  res.json({ call: appelsRoutes.progress(call, req.creatorId, req.query) });
});

app.post('/api/calls/:id/answer', requireAuth, async (req, res) => {
  const updated = await db.query(
    "UPDATE calls SET answer_sdp = $1, status = 'accepted', answered_at = now(), updated_at = now() WHERE id = $2 AND callee_id = $3 AND status = 'ringing' RETURNING id",
    [String(req.body.answer || ''), req.params.id, req.creatorId]
  );
  if (!updated) return res.status(409).json({ error: 'L\'appelant a raccroché : cet appel n\'est plus disponible.' });
  fcm.callStop(req.creatorId, req.params.id).catch(() => {}); // décroché ici : ses autres téléphones arrêtent de sonner
  res.json({ accepted: true });
});
// Chemins réseau trouvés après le début de l'appel (envoyés au fur et à mesure) : l'autre téléphone les essaie aussi.
// Sans cela, sur les réseaux mobiles, la connexion se fait mal ou le son ne passe que dans un sens.
app.post('/api/calls/:id/ice', requireAuth, async (req, res) => {
  const list = (Array.isArray(req.body.candidates) ? req.body.candidates : []).slice(0, 30)
    .filter((c) => c && typeof c.candidate === 'string' && c.candidate.length < 600)
    .map((c) => ({ candidate: c.candidate, sdpMid: c.sdpMid == null ? null : String(c.sdpMid).slice(0, 20), sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null }));
  if (!list.length) return res.json({ added: 0 });
  const r = await db.query(
    `UPDATE calls SET caller_ice = CASE WHEN caller_id = $2 AND jsonb_array_length(caller_ice) < 80 THEN caller_ice || $3::jsonb ELSE caller_ice END,
                      callee_ice = CASE WHEN callee_id = $2 AND jsonb_array_length(callee_ice) < 80 THEN callee_ice || $3::jsonb ELSE callee_ice END
     WHERE id = $1 AND (caller_id = $2 OR callee_id = $2) AND status IN ('ringing', 'accepted') RETURNING id`,
    [req.params.id, req.creatorId, JSON.stringify(list)]);
  res.json({ added: r ? list.length : 0 });
});

app.post('/api/calls/:id/reject', requireAuth, async (req, res) => {
  await db.query(
    "UPDATE calls SET status = 'rejected', ended_at = now(), updated_at = now() WHERE id = $1 AND callee_id = $2 AND status = 'ringing'",
    [req.params.id, req.creatorId]
  );
  fcm.callStop(req.creatorId, req.params.id).catch(() => {}); // refusé ici : ses autres téléphones arrêtent de sonner
  res.json({ rejected: true });
});

app.post('/api/calls/:id/end', requireAuth, async (req, res) => {
  const ended = await db.query(
    "UPDATE calls SET status = CASE WHEN status = 'ringing' THEN 'missed' ELSE 'ended' END, ended_at = now(), updated_at = now() WHERE id = $1 AND (caller_id = $2 OR callee_id = $2) AND status IN ('ringing', 'accepted') RETURNING id, status, caller_id, callee_id, space",
    [req.params.id, req.creatorId]
  );
  // L'appelant a raccroché avant la réponse : le téléphone de l'appelé arrête de sonner (« Appel manqué »).
  if (ended && ended.status === 'missed' && ended.caller_id === req.creatorId) {
    db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]).then((c) =>
      push.sendTo(ended.callee_id, { kind: 'appel_fin', urgent: true, ttl: 60, tag: `call:${ended.id}`, link: `${{ zando: 'zandodm', projets: 'projetdm' }[ended.space] || 'dm'}:${req.creatorId}`,
        title: '📞 Appel manqué', body: `${c ? c.name : 'Quelqu\'un'} a essayé de t'appeler.` })).catch(() => {});
  }
  res.json({ ended: true });
});

// Appels manqués (affichés sur l'onglet Messages jusqu'à ce qu'on les ait vus).
const MISSED_SQL = `c.callee_id = $1 AND NOT c.callee_seen AND (c.status = 'missed'
  OR (c.status = 'ringing' AND c.created_at < now() - interval '60 seconds'))`;
// Appel d'un contact du téléphone : compté dans « 👥 Groupes », pas dans « 📞 Appels ».
const CONTACT_CALL_SQL = 'EXISTS (SELECT 1 FROM phone_contacts pc WHERE pc.owner_id = c.callee_id AND pc.contact_id = c.caller_id)';
app.get('/api/calls-missed', requireAuth, async (req, res) => {
  const calls = await db.all(
    `SELECT c.id, c.kind, c.created_at, c.caller_id, cr.name AS caller_name FROM calls c JOIN creators cr ON cr.id = c.caller_id
     WHERE c.callee_id = $1 AND c.status IN ('missed', 'ringing') AND c.created_at > now() - interval '30 days'
       AND (c.status = 'missed' OR c.created_at < now() - interval '60 seconds')
     ORDER BY c.created_at DESC LIMIT 20`, [req.creatorId]);
  const unseen = await db.query(`SELECT COUNT(*)::int AS n FROM calls c WHERE ${MISSED_SQL} AND c.space IS NULL AND NOT ${CONTACT_CALL_SQL}`, [req.creatorId]);
  const unseenGroups = await db.query(`SELECT COUNT(*)::int AS n FROM calls c WHERE ${MISSED_SQL} AND c.space IS NULL AND ${CONTACT_CALL_SQL}`, [req.creatorId]);
  const contactIds = new Set((await db.all('SELECT contact_id FROM phone_contacts WHERE owner_id = $1', [req.creatorId])).map((r) => r.contact_id));
  res.json({ calls: calls.filter((c) => !contactIds.has(c.caller_id)), unseen: unseen.n, unseenGroups: unseenGroups.n });
});
// { space: 'groups' } : appels manqués des contacts vus (dans Groupes) ; sinon ceux de la partie « Appels ».
app.post('/api/calls-missed/seen', requireAuth, async (req, res) => {
  const groups = req.body && req.body.space === 'groups', space = projetsRoutes.espaceOf(req.body && req.body.space);
  if (space) { await db.query(`UPDATE calls c SET callee_seen = TRUE WHERE ${MISSED_SQL} AND c.space = $2`, [req.creatorId, space]); return res.json({ ok: true }); }
  await db.query(`UPDATE calls c SET callee_seen = TRUE WHERE ${MISSED_SQL} AND c.space IS NULL AND ${groups ? '' : 'NOT '}${CONTACT_CALL_SQL}`, [req.creatorId]);
  res.json({ ok: true });
});

// ==================== MESSAGERIE PRIVÉE ====================

// Liste des conversations du créateur connecté : dernier message avec chaque personne.
app.get('/api/conversations', requireAuth, async (req, res) => {
  // ?space=zando ou projets : conversations de cet espace seulement ; sinon « Messages », sans celles des espaces.
  const space = projetsRoutes.espaceOf(req.query.space);
  const conversations = await db.all(
    `SELECT DISTINCT ON (other_id) other_id, cr.name AS other_name, cr.photo_url AS other_photo, cr.last_seen_at AS other_seen,
            CASE WHEN m.deleted_at IS NOT NULL THEN '🚫 Message supprimé' ELSE COALESCE(NULLIF(m.text, ''), '📎 ' || m.file_name,
              CASE WHEN m.shared_content_id IS NOT NULL THEN '🔗 Publication partagée' END) END AS last_text,
            m.created_at, m.sender_id = $1 AS last_mine, m.read_at IS NOT NULL AS last_read
     FROM (
       SELECT CASE WHEN sender_id = $1 THEN recipient_id ELSE sender_id END AS other_id, sender_id, text, file_name, created_at, deleted_at, read_at, shared_content_id
       FROM direct_messages WHERE (sender_id = $1 OR recipient_id = $1) AND space IS NOT DISTINCT FROM $2
     ) m JOIN creators cr ON cr.id = m.other_id
     ORDER BY other_id, m.created_at DESC`,
    [req.creatorId, space]
  );
  conversations.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const unread = await db.all('SELECT sender_id, COUNT(*)::int AS n FROM direct_messages WHERE recipient_id = $1 AND read_at IS NULL AND space IS NOT DISTINCT FROM $2 GROUP BY sender_id', [req.creatorId, space]);
  const unreadBy = new Map(unread.map((u) => [u.sender_id, u.n]));
  // Conversations avec les contacts du téléphone : rangées dans « Groupes » (aperçu caché si les groupes sont protégés).
  const contactIds = new Set(space ? [] : (await db.all('SELECT contact_id FROM phone_contacts WHERE owner_id = $1', [req.creatorId])).map((r) => r.contact_id));
  const groupsOpen = contactIds.size ? await pin.groupsOpen(req) : true;
  for (const c of conversations) {
    c.online = isOnline(c.other_seen); if (c.online) c.other_seen = null; c.unread = unreadBy.get(c.other_id) || 0; c.otherPhotoUrl = await createDownloadUrl(c.other_photo).catch(() => null); delete c.other_photo;
    c.isContact = contactIds.has(c.other_id);
    if (c.isContact) c.last_text = groupsOpen ? '' : '🔒'; // l'aperçu ne sort pas de « Groupes »
  }
  res.json({ conversations });
});

app.get('/api/messages-unread', requireAuth, async (req, res) => {
  const dm = await db.query('SELECT COUNT(*)::int AS n FROM direct_messages WHERE recipient_id = $1 AND read_at IS NULL', [req.creatorId]);
  const gr = await db.query(
    `SELECT COUNT(*)::int AS n FROM group_messages gm JOIN chat_group_members m ON m.group_id = gm.group_id AND m.creator_id = $1
     WHERE gm.id > COALESCE(m.last_read_id, 0) AND gm.sender_id IS DISTINCT FROM $1`, [req.creatorId]);
  const missed = await db.query(`SELECT COUNT(*)::int AS n FROM calls c WHERE ${MISSED_SQL}`, [req.creatorId]);
  const sup = await db.query(
    `SELECT COUNT(*) FILTER (WHERE t.category <> 'annonce')::int AS n, COUNT(*) FILTER (WHERE t.category = 'annonce')::int AS a
     FROM support_messages m JOIN support_threads t ON t.id = m.thread_id
     WHERE t.creator_id = $1 AND m.author = 'equipe' AND m.created_at > t.user_read_at`, [req.creatorId]).catch(() => ({ n: 0, a: 0 }));
  // Messages et appels manqués des espaces Zando et Entrepreneurs (affichés sur leur image).
  const spaces = { zando: 0, projets: 0 };
  for (const r of await db.all('SELECT space, COUNT(*)::int AS n FROM direct_messages WHERE recipient_id = $1 AND read_at IS NULL AND space IS NOT NULL GROUP BY space', [req.creatorId])) if (r.space in spaces) spaces[r.space] += r.n;
  for (const r of await db.all(`SELECT c.space, COUNT(*)::int AS n FROM calls c WHERE ${MISSED_SQL} AND c.space IS NOT NULL GROUP BY c.space`, [req.creatorId])) if (r.space in spaces) spaces[r.space] += r.n;
  for (const r of await db.all(`SELECT g.space, COUNT(*)::int AS n FROM group_messages gm JOIN chat_groups g ON g.id = gm.group_id AND g.space IS NOT NULL JOIN chat_group_members m ON m.group_id = gm.group_id AND m.creator_id = $1
     WHERE gm.id > COALESCE(m.last_read_id, 0) AND gm.sender_id IS DISTINCT FROM $1 GROUP BY g.space`, [req.creatorId])) if (r.space in spaces) spaces[r.space] += r.n;
  // announce : messages de « l'équipe Eaji » (annonces) pas encore lus, comptés dans le badge de Messages.
  res.json({ total: dm.n + gr.n, direct: dm.n, groups: gr.n, missedCalls: missed.n, support: sup.n, announce: sup.a || 0, spaces });
});

app.get('/api/messages/:withCreatorId', requireAuth, async (req, res) => {
  const messages = await db.all(
    `SELECT * FROM direct_messages
     WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1)) AND space IS NOT DISTINCT FROM $3
     ORDER BY created_at ASC`,
    [req.creatorId, req.params.withCreatorId, projetsRoutes.espaceOf(req.query.space)]
  );
  for (const m of messages) await chat.withUrls(m);
  await db.query('UPDATE direct_messages SET read_at = now() WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL AND space IS NOT DISTINCT FROM $3', [req.creatorId, req.params.withCreatorId, projetsRoutes.espaceOf(req.query.space)]);
  const other = await db.query('SELECT last_seen_at, messages_off_at, calls_off_at FROM creators WHERE id = $1', [req.params.withCreatorId]).catch(() => null);
  const ici = !projetsRoutes.espaceOf(req.query.space); // messages ou appels fermés : l'application le dit dans la conversation
  const messagesOff = Boolean(ici && other && other.messages_off_at && await messagesClosed(req.creatorId, req.params.withCreatorId));
  const callsOff = Boolean(ici && other && other.calls_off_at && await callsClosed(req.creatorId, req.params.withCreatorId));
  const live = other && isOnline(other.last_seen_at); // en ligne : l'heure change sans arrêt, elle n'est pas envoyée (sinon tout repart à chaque fois)
  res.json({ messages, contact: other ? { online: live, lastSeen: live ? null : other.last_seen_at, messagesOff, callsOff } : null });
});

// Derniers messages avec une personne : réponse directe depuis une notification, sans ouvrir la conversation.
app.get('/api/messages/:withCreatorId/recent', requireAuth, async (req, res) => {
  const rows = await db.all(
    `SELECT id, sender_id = $1 AS mine, CASE WHEN deleted_at IS NOT NULL THEN '🚫 Message supprimé' ELSE text END AS text,
            audio_key IS NOT NULL AS voice, CASE WHEN deleted_at IS NULL THEN file_name END AS file, shared_content_id IS NOT NULL AS shared, created_at
     FROM direct_messages WHERE ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1)) AND space IS NOT DISTINCT FROM $3
     ORDER BY created_at DESC LIMIT 4`, [req.creatorId, req.params.withCreatorId, projetsRoutes.espaceOf(req.query.space)]);
  await db.query('UPDATE direct_messages SET read_at = now() WHERE recipient_id = $1 AND sender_id = $2 AND read_at IS NULL AND space IS NOT DISTINCT FROM $3', [req.creatorId, req.params.withCreatorId, projetsRoutes.espaceOf(req.query.space)]);
  res.json({ messages: rows.reverse() });
});

app.post('/api/messages/:withCreatorId', requireAuth, async (req, res) => {
  const { text, audioKey } = req.body;
  const space = projetsRoutes.espaceOf(req.body.space), link = `${{ zando: 'zandodm', projets: 'projetdm' }[space] || 'dm'}:${req.creatorId}`, mark = space === 'zando' ? '🌐 Zando · ' : space ? '🤝 Entrepreneurs · ' : '';
  if (!space && await messagesClosed(req.creatorId, req.params.withCreatorId)) return res.status(403).json({ error: MESSAGES_OFF });
  if (audioKey) {
    // Message vocal : la clé doit avoir été délivrée à cet expéditeur.
    if (!String(audioKey).startsWith(`${req.creatorId}/`)) return res.status(403).json({ error: 'Message vocal non autorisé.' });
    if (req.params.withCreatorId === req.creatorId) return res.status(400).json({ error: 'Tu ne peux pas t\'écrire à toi-même.' });
    if (await isBlockedBetween(req.creatorId, req.params.withCreatorId)) return res.status(403).json({ error: 'Tu ne peux pas écrire à ce compte.' });
    const voice = await db.query(
      'INSERT INTO direct_messages (sender_id, recipient_id, text, audio_key, space) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [req.creatorId, req.params.withCreatorId, '🎤 Message vocal', audioKey, space]
    );
    const vs = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
    if (vs) notify(req.params.withCreatorId, 'message', `🎤 ${vs.name} t'a envoyé un message vocal.`, link, { title: mark + vs.name, body: '🎤 Message vocal' });
    return res.status(201).json({ messageId: voice.id });
  }
  // Pièce jointe (photo, vidéo, document, musique… tout type de fichier).
  const att = chat.readAttachment(req);
  if (!att.ok) return res.status(403).json({ error: 'Fichier non autorisé.' });
  if (att.file) {
    if (req.params.withCreatorId === req.creatorId) return res.status(400).json({ error: 'Tu ne peux pas t\'écrire à toi-même.' });
    if (await isBlockedBetween(req.creatorId, req.params.withCreatorId)) return res.status(403).json({ error: 'Tu ne peux pas écrire à ce compte.' });
    const fm = await db.query(
      'INSERT INTO direct_messages (sender_id, recipient_id, text, file_key, file_name, file_mime, file_size, space) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
      [req.creatorId, req.params.withCreatorId, String(text || '').trim().slice(0, MSG_MAX_CHARS), att.file.key, att.file.name, att.file.mime, att.file.size, space]);
    const snd = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
    if (snd) notify(req.params.withCreatorId, 'message', `📎 ${snd.name} t'a envoyé un fichier.`, link,
      { title: mark + snd.name, body: `📎 ${String(att.file.mime || '').startsWith('image/') ? 'Photo' : String(att.file.mime || '').startsWith('video/') ? 'Vidéo' : att.file.name}` });
    return res.status(201).json({ messageId: fm.id });
  }
  if (!text || !String(text).trim()) return res.status(400).json({ error: 'Message vide.' });
  if (textTooLong(text, 'message')) return res.status(400).json({ error: textTooLong(text, 'message') });
  if (req.params.withCreatorId === req.creatorId) return res.status(400).json({ error: 'Tu ne peux pas t\'écrire à toi-même.' });
  if (await isBlockedBetween(req.creatorId, req.params.withCreatorId)) return res.status(403).json({ error: 'Tu ne peux pas écrire à ce compte.' });
  const message = await db.query(
    'INSERT INTO direct_messages (sender_id, recipient_id, text, space) VALUES ($1, $2, $3, $4) RETURNING id',
    [req.creatorId, req.params.withCreatorId, text, space]
  );
  const sender = await db.query('SELECT name FROM creators WHERE id = $1', [req.creatorId]);
  if (sender) notify(req.params.withCreatorId, 'message', `💬 Nouveau message de ${sender.name}.`, link,
    { title: mark + sender.name, body: String(text).trim().slice(0, 160) });
  res.status(201).json({ messageId: message.id });
});

// Modifier ou supprimer un message envoyé par erreur (seulement par celui qui l'a envoyé).
app.patch('/api/messages/item/:id', requireAuth, async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Message vide.' });
  if (textTooLong(text, 'message')) return res.status(400).json({ error: textTooLong(text, 'message') });
  await chatRoutes.archiveMessage(db, 'prive', String(req.params.id), 'modifie', req.creatorId);
  const m = await db.query(
    `UPDATE direct_messages SET text = $3, edited_at = now() WHERE id::text = $1 AND sender_id = $2 AND deleted_at IS NULL AND audio_key IS NULL AND file_key IS NULL
     RETURNING id`, [String(req.params.id), req.creatorId, text]);
  if (!m) return res.status(404).json({ error: 'Tu ne peux modifier que tes propres messages écrits.' });
  res.json({ edited: true });
});
app.delete('/api/messages/item/:id', requireAuth, async (req, res) => {
  await chatRoutes.archiveMessage(db, 'prive', String(req.params.id), 'supprime', req.creatorId);
  const m = await db.query(
    `UPDATE direct_messages SET deleted_at = now(), text = '', audio_key = NULL, file_key = NULL, file_name = NULL, file_mime = NULL, file_size = NULL
     WHERE id::text = $1 AND sender_id = $2 AND deleted_at IS NULL RETURNING id`, [String(req.params.id), req.creatorId]);
  if (!m) return res.status(404).json({ error: 'Tu ne peux supprimer que tes propres messages.' });
  res.json({ deleted: true });
});

app.post('/api/content/:id/report', requireAuth, async (req, res) => {
  const reason = (req.body.reason || '').trim() || 'Contenu inapproprié';
  await db.query(
    'INSERT INTO content_reports (content_id, reported_by, reason) VALUES ($1, $2, $3)',
    [req.params.id, req.creatorId, reason]
  );
  res.status(201).json({ reported: true });
});

// Retrait de contenu : réservé aux administrateurs, toujours journalisé.
app.get('/api/admin/content-review', requireAdminPermission('moderer_contenu'), async (req, res) => {
  const items = await db.all(
    `SELECT c.id, c.title, c.content_type, c.storage_url, c.created_at, cr.name AS creator_name
     FROM content_items c JOIN creators cr ON cr.id = c.creator_id WHERE c.status = 'en_revue' ORDER BY c.created_at ASC LIMIT 100`);
  for (const i of items) { i.fileUrl = await createDownloadUrl(i.storage_url).catch(() => null); delete i.storage_url; }
  res.json({ items });
});
app.post('/api/admin/content/:id/approve', requireAdminPermission('moderer_contenu'), async (req, res) => {
  const c = await db.query("UPDATE content_items SET status = 'actif' WHERE id = $1 AND status = 'en_revue' RETURNING creator_id, title", [req.params.id]);
  if (!c) return res.status(404).json({ error: 'Publication introuvable ou déjà traitée.' });
  await db.query("INSERT INTO moderation_actions (content_id, admin_id, action, reason) VALUES ($1, $2, 'restauration', 'Vérifiée par l''équipe (détection impossible sur le téléphone)')", [req.params.id, req.adminId]).catch(() => {});
  notify(c.creator_id, 'publication', `✅ Ta publication « ${c.title} » a été vérifiée : elle est maintenant visible.`, 's-contenu');
  res.json({ approved: true });
});

app.delete('/api/content/:id', requireAdminPermission('moderer_contenu'), async (req, res) => {
  const reason = req.body.reason || 'Retiré par un administrateur';
  await db.query("UPDATE content_items SET status = 'retire' WHERE id = $1", [req.params.id]);
  await db.query(
    "INSERT INTO moderation_actions (content_id, admin_id, action, reason) VALUES ($1, $2, 'retrait', $3)",
    [req.params.id, req.adminId, reason]
  );
  res.json({ removed: true });
});

// ==================== ADMINISTRATION ====================

// Seul l'admin principal peut approuver un nouvel administrateur.
app.post('/api/admin/approve', requireAdminPrincipal, async (req, res) => {
  const { name, phone, password, permissions } = req.body;
  const jobTitle = String(req.body.jobTitle || '').trim().slice(0, 80) || null;
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!name || !phone || !password) return res.status(400).json({ error: 'Nom, téléphone et mot de passe initial sont requis.' });
  const weak = adminPasswordProblem(password);
  if (weak) return res.status(400).json({ error: weak });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Email invalide.' });
  const taken = await db.query('SELECT 1 FROM admin_phone_numbers WHERE phone = $1', [phone]);
  if (taken) return res.status(409).json({ error: 'Ce numéro est déjà utilisé par un administrateur.' });
  const passwordHash = await bcrypt.hash(password, 12);
  const admin = await db.query(
    "INSERT INTO admins (name, phone, password_hash, role, approved_by) VALUES ($1, $2, $3, 'admin', $4) RETURNING id",
    [name, phone, passwordHash, req.adminId]
  );
  await db.query('INSERT INTO admin_phone_numbers (admin_id, phone) VALUES ($1, $2)', [admin.id, phone]);
  if (email) await db.query('UPDATE admins SET email = $1 WHERE id = $2', [email, admin.id]);
  if (jobTitle) await db.query('UPDATE admins SET job_title = $1 WHERE id = $2', [jobTitle, admin.id]);
  await security.log('admin_ajoute', 'alerte', { detail: `Nouvel administrateur secondaire : ${String(name).slice(0, 60)} (${String(phone).slice(0, 20)}).` }).catch(() => {});
  for (const permission of (Array.isArray(permissions) ? permissions : []).filter((p) => ADMIN_TASK_KEYS.includes(p))) {
    await db.query(
      'INSERT INTO admin_permissions (admin_id, permission, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [admin.id, permission, req.adminId]
    );
  }
  res.status(201).json({ adminId: admin.id });
});

// Email de connexion d'un administrateur secondaire (il y reçoit son code ; jamais affiché à l'écran).
app.post('/api/admin/:id/email', requireAdminPrincipal, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 160) return res.status(400).json({ error: 'Email invalide.' });
  const r = await db.query("UPDATE admins SET email = $1, token_version = token_version + 1 WHERE id = $2 AND role <> 'admin_principal' RETURNING name", [email, req.params.id]);
  if (!r) return res.status(404).json({ error: 'Administrateur secondaire introuvable.' });
  await security.log('admin_email_change', 'alerte', { detail: `Email de connexion de l'administrateur ${r.name} changé (${maskEmail(email)}).` }).catch(() => {});
  res.json({ saved: true, email: maskEmail(email) });
});

// Suspendre / réactiver un administrateur secondaire (ses connexions sont coupées tout de suite).
app.post('/api/admin/:id/status', requireAdminPrincipal, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const status = req.body.status === 'actif' ? 'actif' : 'suspendu';
  const r = await db.query("UPDATE admins SET status = $1, token_version = token_version + 1 WHERE id = $2 AND role <> 'admin_principal' RETURNING name", [status, req.params.id]);
  if (!r) return res.status(404).json({ error: 'Administrateur secondaire introuvable.' });
  await security.log('admin_statut', 'alerte', { detail: `Administrateur ${r.name} : ${status === 'actif' ? 'réactivé' : 'suspendu'}.` }).catch(() => {});
  res.json({ status });
});

// Qui suis-je ? (nom et rôle de l'administrateur connecté)
app.get('/api/admin/me', async (req, res) => {
  try {
    const admin = await authenticateAdminToken(req);
    const perms = admin.role === 'admin_principal' ? ADMIN_TASK_KEYS
      : (await db.all('SELECT permission FROM admin_permissions WHERE admin_id = $1', [admin.id])).map((r) => r.permission);
    const t = await db.query('SELECT job_title FROM admins WHERE id = $1', [admin.id]);
    res.json({ id: admin.id, name: admin.name, role: admin.role, permissions: perms, jobTitle: (t && t.job_title) || null });
  } catch (e) {
    res.status(e.status || 401).json({ error: e.message });
  }
});

// Liste des administrateurs et de leurs permissions (principal uniquement).
app.get('/api/admin/admins', requireAdminPrincipal, async (req, res) => {
  const admins = await db.all(
    `SELECT a.id, a.name, a.role, a.status, a.email IS NOT NULL AS has_email, a.job_title,
            (SELECT array_agg(permission) FROM admin_permissions WHERE admin_id = a.id) AS permission_list,
            (SELECT string_agg(phone, ', ') FROM admin_phone_numbers WHERE admin_id = a.id) AS phones,
            (SELECT string_agg(permission, ', ') FROM admin_permissions WHERE admin_id = a.id) AS permissions
     FROM admins a ORDER BY a.role DESC, a.created_at`
  );
  res.json({ admins, tasks: ADMIN_TASKS });
});

// Chiffres réels du tableau de bord administrateur.
app.get('/api/admin/stats', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
  const counts = await db.query(
    `SELECT
       (SELECT COUNT(*)::int FROM creators) AS creators,
       (SELECT COUNT(*)::int FROM creators WHERE account_status = 'suspendu') AS suspended,
       (SELECT COUNT(*)::int FROM content_items WHERE status = 'actif') AS contents,
       (SELECT COUNT(*)::int FROM content_reports r JOIN content_items c ON c.id = r.content_id
          WHERE c.status = 'actif') AS open_reports,
       (SELECT COUNT(*)::int FROM creators c WHERE
          GREATEST(COALESCE((SELECT subscriber_count FROM subscriber_counts WHERE creator_id = c.id
                             ORDER BY verified_at DESC LIMIT 1), 0),
                   (SELECT COUNT(*) FROM follows WHERE followed_id = c.id)) >= 1000
          AND (SELECT COALESCE(SUM(view_count), 0) FROM content_items WHERE creator_id = c.id AND NOT ai_generated) >= 1000
          AND c.country_code = ANY($1::text[])) AS eligible`,
    [`{${[...MONETIZED_COUNTRIES].join(',')}}`]
  );
  const latest = await db.all(
    'SELECT name, country_code, created_at FROM creators ORDER BY created_at DESC LIMIT 5'
  );
  res.json({ ...counts, latest });
});

// Contenus signalés par les utilisateurs.
app.get('/api/admin/reports', requireAdminPermission('moderer_contenu'), async (req, res) => {
  const reports = await db.all(
    `SELECT r.id, r.reason, r.created_at, c.id AS content_id, c.title, c.content_type, c.status,
            cr.name AS creator_name, rp.name AS reported_by_name
     FROM content_reports r
     JOIN content_items c ON c.id = r.content_id
     JOIN creators cr ON cr.id = c.creator_id
     LEFT JOIN creators rp ON rp.id = r.reported_by
     ORDER BY r.created_at DESC LIMIT 200`
  );
  res.json({ reports });
});

// Changement de mot de passe d'un administrateur (vérifie l'ancien).
app.post('/api/admin/auth/change-password', async (req, res) => {
  let admin;
  try { admin = await authenticateAdminToken(req); }
  catch (e) { return res.status(401).json({ error: e.message }); }
  const { currentPassword, newPassword } = req.body;
  const weak = adminPasswordProblem(newPassword);
  if (weak) return res.status(400).json({ error: weak });
  if (!(await bcrypt.compare(currentPassword || '', admin.password_hash || ''))) {
    return res.status(401).json({ error: 'Mot de passe actuel incorrect.' });
  }
  // Toutes les autres connexions de cet administrateur sont coupées ; celle-ci reçoit un nouveau jeton.
  const up = await db.query('UPDATE admins SET password_hash = $1, token_version = token_version + 1 WHERE id = $2 RETURNING token_version, role',
    [await bcrypt.hash(newPassword, 12), admin.id]);
  // Les appareils « connus » sont oubliés, sauf celui-ci.
  await db.query('DELETE FROM admin_devices WHERE admin_id = $1', [admin.id]).catch(() => {});
  await adminSecure.rememberAdminDevice(admin.id, req);
  await security.log('admin_mot_de_passe', 'alerte', { detail: `Mot de passe administrateur changé (${admin.name}) : ses autres connexions sont coupées.` }).catch(() => {});
  res.json({ updated: true, token: adminAuth.adminToken(signSessionToken, { id: admin.id, token_version: up.token_version }, { keep: req.body.keep === true }) });
});
// Mot de passe administrateur : 12 caractères au moins, avec des lettres et des chiffres, pas une suite évidente.
function adminPasswordProblem(p) {
  p = String(p || '');
  if (p.length < 12) return 'Le mot de passe administrateur doit contenir au moins 12 caractères.';
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) return 'Mets des lettres ET des chiffres dans le mot de passe administrateur.';
  if (/^(.)\1+$/.test(p) || /(0123|1234|2345|3456|4567|5678|6789|azerty|qwerty|password|motdepasse|eaji)/i.test(p)) return 'Mot de passe trop facile à deviner : choisis-en un autre.';
  return null;
}

// Seul l'administrateur principal choisit les permissions d'un administrateur secondaire.
app.post('/api/admin/:id/permissions', requireAdminPrincipal, async (req, res) => {
  const { permission } = req.body;
  if (!ADMIN_TASK_KEYS.includes(permission) || !/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Tâche inconnue.' });
  await db.query(
    `INSERT INTO admin_permissions (admin_id, permission, granted_by) VALUES ($1, $2, $3)
     ON CONFLICT (admin_id, permission) DO NOTHING`,
    [req.params.id, permission, req.adminId]
  );
  res.status(201).json({ granted: permission });
});

// Changer d'un coup le poste et les tâches d'un administrateur secondaire.
app.put('/api/admin/:id/tasks', requireAdminPrincipal, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const target = await db.query("SELECT id, name FROM admins WHERE id = $1 AND role <> 'admin_principal'", [req.params.id]);
  if (!target) return res.status(404).json({ error: 'Administrateur secondaire introuvable.' });
  const wanted = [...new Set((Array.isArray(req.body.permissions) ? req.body.permissions : []).filter((p) => ADMIN_TASK_KEYS.includes(p)))];
  const jobTitle = String(req.body.jobTitle || '').trim().slice(0, 80) || null;
  await db.query('UPDATE admins SET job_title = $1 WHERE id = $2', [jobTitle, target.id]);
  await db.query('DELETE FROM admin_permissions WHERE admin_id = $1 AND NOT (permission = ANY($2::text[]))', [target.id, wanted]);
  for (const p of wanted) {
    await db.query('INSERT INTO admin_permissions (admin_id, permission, granted_by) VALUES ($1, $2, $3) ON CONFLICT (admin_id, permission) DO NOTHING', [target.id, p, req.adminId]);
  }
  await security.log('admin_taches', 'info', { detail: `Tâches de l'administrateur ${target.name} : ${wanted.join(', ') || 'aucune'}${jobTitle ? ` (poste : ${jobTitle})` : ''}.` }).catch(() => {});
  res.json({ saved: true, permissions: wanted, jobTitle });
});

app.delete('/api/admin/:id/permissions/:permission', requireAdminPrincipal, async (req, res) => {
  await db.query('DELETE FROM admin_permissions WHERE admin_id = $1 AND permission = $2', [req.params.id, req.params.permission]);
  res.json({ revoked: req.params.permission });
});

// Modifier ou suspendre le compte d'un utilisateur — pour agir contre un
// utilisateur dangereux à tout moment. Réservé aux admins avec la permission dédiée.
// Liste réelle des comptes créateurs (pour le panneau administrateur).
app.get('/api/admin/creators', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
  const creators = await db.all(
    `SELECT c.id, c.name, c.email, c.phone, c.country_code, c.city, c.zone, c.account_status, c.created_at, c.last_seen_at,
            GREATEST(
              COALESCE((SELECT subscriber_count FROM subscriber_counts WHERE creator_id = c.id
                        ORDER BY verified_at DESC LIMIT 1), 0),
              (SELECT COUNT(*)::int FROM follows WHERE followed_id = c.id)
            ) AS subscribers,
            (SELECT MAX(ends_at) FROM premium_subscriptions WHERE creator_id = c.id AND ends_at > now()) AS premium_until,
            (SELECT MAX(ends_at) FROM premium_subscriptions WHERE creator_id = c.id AND ends_at > now() AND plan LIKE 'entreprise%') AS business_until,
            EXISTS (SELECT 1 FROM premium_subscriptions WHERE creator_id = c.id AND ends_at > now() AND plan LIKE '%_offert') AS has_gift,
            (SELECT COALESCE(SUM(view_count), 0)::int FROM content_items WHERE creator_id = c.id AND status <> 'supprime') AS views,
            (SELECT COUNT(*)::int FROM content_view_log v WHERE v.creator_id = c.id AND v.day >= date_trunc('month', now())::date) AS month_views,
            (SELECT COUNT(*)::int FROM watch_flags w WHERE w.creator_id = c.id AND NOT w.resolved) AS open_flags
     FROM creators c
     WHERE ($1::text IS NULL OR c.country_code = $1) AND ($2::text IS NULL OR lower(trim(c.city)) = lower($2))
     LIMIT 5000`,
    [req.query.country ? String(req.query.country).toUpperCase() : null, req.query.city ? String(req.query.city).trim() : null]
  );
  creators.forEach((c) => { c.monetized = isMonetizedCreator(c.country_code, c.phone); c.online = isOnline(c.last_seen_at); });
  // Classement : par abonnés (défaut), par vues, ou du plus récent au plus ancien.
  const sort = ['abonnes', 'vues', 'recent'].includes(req.query.sort) ? req.query.sort : 'abonnes';
  creators.sort((x, y) => sort === 'vues' ? (y.views - x.views) || (y.subscribers - x.subscribers)
    : sort === 'recent' ? new Date(y.created_at) - new Date(x.created_at)
    : (y.subscribers - x.subscribers) || (y.views - x.views));
  // Villes : total des abonnés et des vues de tous leurs comptes (pour repérer où sont les créateurs à payer).
  const cityMap = new Map();
  for (const c of creators) {
    if (c.account_status === 'supprime') continue;
    const city = String(c.city || '').trim() ? String(c.city).trim().toLowerCase().replace(/(^|[\s-])\S/g, (m) => m.toUpperCase()) : '(ville non indiquée)';
    const k = `${c.country_code}|${city}`;
    const e = cityMap.get(k) || { country_code: c.country_code, city, accounts: 0, subscribers: 0, views: 0, month_views: 0 };
    e.accounts++; e.subscribers += Number(c.subscribers) || 0; e.views += Number(c.views) || 0; e.month_views += Number(c.month_views) || 0;
    cityMap.set(k, e);
  }
  const cities = [...cityMap.values()].sort((x, y) => sort === 'vues' ? y.views - x.views : (y.subscribers - x.subscribers) || (y.views - x.views));
  // Regroupement : nombre de comptes par pays et par ville (pour les filtres et les envois groupés).
  const groups = await db.all(
    `SELECT country_code, COALESCE(NULLIF(initcap(lower(trim(city))), ''), '(ville non indiquée)') AS city, COUNT(*)::int AS n
     FROM creators WHERE account_status <> 'supprime'
     GROUP BY 1, 2 ORDER BY country_code, n DESC`);
  res.json({ creators, groups, cities, sort });
});

// Abonnés d'un compte (vus par l'administration), par pages de 50 : la liste ne s'ouvre que sur demande.
app.get('/api/admin/creators/:id/followers', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const total = await db.query('SELECT COUNT(*)::int AS n FROM follows WHERE followed_id = $1', [req.params.id]);
  const followers = await db.all(
    `SELECT cr.id, cr.name, cr.country_code, cr.city, cr.phone, f.created_at FROM follows f JOIN creators cr ON cr.id = f.follower_id
     WHERE f.followed_id = $1 ORDER BY f.created_at DESC LIMIT 50 OFFSET $2`, [req.params.id, offset]);
  res.json({ total: total.n, offset, followers });
});

// ==================== MESSAGES DE L'ADMINISTRATION À TOUS LES COMPTES ====================
// Envoi automatique d'une alerte (changement, panne, maintenance…) à tous les comptes, à un pays
// ou à une ville : notification dans la cloche + sur le téléphone (même écran verrouillé).
function broadcastAudience(body) {
  const scope = ['tous', 'pays', 'ville'].includes(body.scope) ? body.scope : null;
  const country = body.countryCode ? String(body.countryCode).toUpperCase() : null;
  const city = cleanCity(body.city);
  if (!scope) return { error: 'Choisis les destinataires.' };
  if (scope !== 'tous' && !isKnownCountry(country)) return { error: 'Choisis le pays.' };
  if (scope === 'ville' && !city) return { error: 'Indique la ville.' };
  return {
    scope, country: scope === 'tous' ? null : country, city: scope === 'ville' ? city : null,
    where: `account_status = 'actif' AND ($1::text IS NULL OR country_code = $1) AND ($2::text IS NULL OR lower(trim(city)) = lower($2))`,
  };
}

app.get('/api/admin/broadcast/count', requireAdminPermission('envoyer_annonces'), async (req, res) => {
  const a = broadcastAudience(req.query);
  if (a.error) return res.status(400).json({ error: a.error });
  const r = await db.query(`SELECT COUNT(*)::int AS n FROM creators WHERE ${a.where}`, [a.country, a.city]);
  res.json({ recipients: r.n });
});

app.post('/api/admin/broadcast', requireAdminPermission('envoyer_annonces'), async (req, res) => {
  const a = broadcastAudience(req.body);
  if (a.error) return res.status(400).json({ error: a.error });
  const title = String(req.body.title || '').trim().slice(0, 80) || '📢 Message de l\'équipe Eaji';
  // Vidéo ou image de l'annonce (envoyée avant par /api/admin/broadcast/media).
  const mediaKey = /^annonces\/[0-9a-f-]{36}\.(mp4|webm|mov|m4v|3gp|jpg|jpeg|png|webp)$/i.test(String(req.body.mediaKey || '')) ? String(req.body.mediaKey) : null;
  const mediaType = mediaKey ? (/\.(jpg|jpeg|png|webp)$/i.test(mediaKey) ? 'image' : 'video') : null;
  const text = String(req.body.text || '').trim().slice(0, 500) || (mediaKey ? (mediaType === 'video' ? '🎬 Vidéo de l\'équipe Eaji' : '🖼️ Image de l\'équipe Eaji') : '');
  if (text.length < 3) return res.status(400).json({ error: 'Écris le message.' });
  const rows = await db.all(`SELECT id FROM creators WHERE ${a.where}`, [a.country, a.city]);
  const b = await db.query(
    `INSERT INTO admin_broadcasts (admin_id, scope, country_code, city, title, text, recipients, media_key, media_type) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [req.adminId, a.scope, a.country, a.city, title, text, rows.length, mediaKey, mediaType]);
  // Un message de « l'équipe Eaji » dans Messages de chacun (une conversation « Annonces » par compte), en une seule fois.
  await db.query(
    `INSERT INTO support_threads (creator_id, category, started_by, user_read_at)
     SELECT c.id, 'annonce', 'equipe', 'epoch' FROM creators c
     WHERE ${a.where.replace(/account_status|country_code|city/g, 'c.$&')}
       AND NOT EXISTS (SELECT 1 FROM support_threads t WHERE t.creator_id = c.id AND t.category = 'annonce')`, [a.country, a.city]);
  const threads = await db.all(
    `INSERT INTO support_messages (thread_id, author, admin_id, text, broadcast_id)
     SELECT t.id, 'equipe', $3, $4, $5 FROM support_threads t JOIN creators c ON c.id = t.creator_id
     WHERE t.category = 'annonce' AND ${a.where.replace(/account_status|country_code|city/g, 'c.$&')}
     RETURNING thread_id`, [a.country, a.city, req.adminId, `${title}\n\n${text}`, b.id]);
  await db.query(`UPDATE support_threads SET updated_at = now(), status = 'ouvert' WHERE id = ANY($1::uuid[])`, [threads.map((t) => t.thread_id)]);
  const threadOf = new Map((await db.all(
    `SELECT t.id, t.creator_id FROM support_threads t WHERE t.id = ANY($1::uuid[])`, [threads.map((t) => t.thread_id)])).map((t) => [t.creator_id, t.id]));
  // Le téléphone de chacun (en arrière-plan, sans faire attendre l'administrateur) : le toucher ouvre le message.
  (async () => { for (const r of rows) await push.sendTo(r.id, { kind: 'annonce', title, body: text, link: threadOf.has(r.id) ? `support:${threadOf.get(r.id)}` : 's-decouvrir', tag: `annonce:${b.id}` }); })() // gardée 24 h si le téléphone est éteint
    .catch((e) => console.error('[Eaji] Envoi groupé interrompu :', e.message));
  res.status(201).json({ sent: true, recipients: rows.length });
});

// Vidéo (ou image) d'une annonce : envoyée par l'administrateur avant l'annonce, rangée dans le stockage.
const BROADCAST_MEDIA_MAX = 300 * 1024 * 1024;
app.post('/api/admin/broadcast/media', requireAdminPermission('envoyer_annonces'), async (req, res) => {
  if (!STORAGE_CONNECTED) return res.status(503).json({ error: "Le stockage de fichiers n'est pas encore activé sur le serveur." });
  const type = String(req.headers['content-type'] || '').toLowerCase();
  const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v', 'video/3gpp': '3gp',
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type.split(';')[0].trim()];
  if (!ext) return res.status(400).json({ error: 'Vidéo (MP4, WebM, MOV) ou image (JPEG, PNG, WebP) attendue.' });
  const length = Number(req.headers['content-length']);
  if (!length) return res.status(400).json({ error: 'Fichier vide.' });
  if (length > BROADCAST_MEDIA_MAX) return res.status(413).json({ error: 'Fichier trop lourd (300 Mo au maximum).' });
  const key = `annonces/${crypto.randomUUID()}.${ext}`;
  await uploadThroughServer(key, type.split(';')[0].trim(), req, length);
  res.status(201).json({ mediaKey: key });
});

// Dernière annonce (30 jours) pour la carte « 📢 Annonce Eaji » en haut de Découvrir et de l'Accueil.
app.get('/api/announcements/current', async (req, res) => {
  const v = optionalViewerId(req);
  const me = /^[0-9a-f-]{36}$/i.test(String(v || '')) ? await db.query('SELECT country_code, city FROM creators WHERE id = $1', [v]).catch(() => null) : null;
  const a = await db.query(
    `SELECT id, title, text, created_at, media_key, media_type FROM admin_broadcasts
     WHERE created_at > now() - interval '30 days'
       AND (country_code IS NULL OR country_code = $1::text)
       AND (city IS NULL OR lower(city) = lower(trim($2::text)))
     ORDER BY created_at DESC LIMIT 1`, [me ? me.country_code : null, me ? me.city : null]);
  if (a) { a.mediaUrl = a.media_key ? await createDownloadUrl(a.media_key).catch(() => null) : null; delete a.media_key; }
  res.json({ announcement: a || null });
});

app.get('/api/admin/broadcasts', requireAdminPermission('envoyer_annonces'), async (req, res) => {
  res.json({ broadcasts: await db.all('SELECT * FROM admin_broadcasts ORDER BY created_at DESC LIMIT 50') });
});

// Suppression DÉFINITIVE d'un compte et de toutes ses données — administrateur principal uniquement
// (jamais accordable à un administrateur secondaire).
app.delete('/api/admin/creators/:id', requireAdminPrincipal, async (req, res) => {
  let deleted;
  try { deleted = await deleteCreatorAccount(pool, req.params.id); }
  catch (e) {
    console.error(`[Eaji] Suppression du compte ${req.params.id} impossible :`, e.message, e.detail || '');
    return res.status(500).json({ error: `Suppression impossible : ${e.message}${e.table ? ' (table ' + e.table + ')' : ''}. Rien n'a été effacé.` });
  }
  if (!deleted) return res.status(404).json({ error: 'Compte introuvable.' });
  console.log(`[Eaji] Compte ${req.params.id} supprimé par l'administrateur ${req.adminId}`);
  // Les fichiers (dont la pièce d'identité et la photo du visage) sont effacés du stockage en arrière-plan.
  deleteCreatorFiles(req.params.id)
    .then((n) => console.log(`[Eaji] ${n} fichier(s) effacé(s) du stockage pour le compte ${req.params.id}`))
    .catch((e) => console.error(`[Eaji] Effacement des fichiers du compte ${req.params.id} à refaire :`, e.message));
  res.json({ deleted: true });
});

app.patch('/api/admin/creators/:id', requireAdminPermission('gerer_comptes_utilisateurs'), async (req, res) => {
  const { accountStatus, name, profileVisibility } = req.body;
  await db.query(
    `UPDATE creators SET
       account_status = COALESCE($1, account_status),
       name = COALESCE($2, name),
       profile_visibility = COALESCE($3, profile_visibility)
     WHERE id = $4`,
    [accountStatus, name, profileVisibility, req.params.id]
  );
  res.json({ updated: true });
});

// ==================== CONNEXION ADMINISTRATEUR (DÉDIÉE) ====================
// Les administrateurs ne sont PAS des créateurs — ce système est séparé de
// /api/auth/login, qui ne concerne que les créateurs.

// À exécuter UNE SEULE FOIS, au tout premier déploiement : crée l'administrateur
// principal. Refuse de s'exécuter si un admin principal existe déjà, pour
// qu'on ne puisse pas s'en servir pour prendre le contrôle plus tard.
app.post('/api/admin/auth/bootstrap-principal', async (req, res) => {
  const existing = await db.query("SELECT 1 FROM admins WHERE role = 'admin_principal'");
  if (existing) {
    return res.status(403).json({ error: 'Un administrateur principal existe déjà — cette route est à usage unique.' });
  }
  const { name, password, phones } = req.body; // phones : tableau, ex: ['+243823239572', '+243850171480']
  if (!name || !password || !Array.isArray(phones) || phones.length === 0) {
    return res.status(400).json({ error: 'name, password et phones (tableau) sont requis.' });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const admin = await db.query(
    "INSERT INTO admins (name, phone, password_hash, role) VALUES ($1, $2, $3, 'admin_principal') RETURNING id",
    [name, phones[0], passwordHash]
  );
  for (const phone of phones) {
    await db.query('INSERT INTO admin_phone_numbers (admin_id, phone) VALUES ($1, $2)', [admin.id, phone]);
  }
  res.status(201).json({ adminId: admin.id });
});

app.post('/api/admin/auth/login', rateLimit('adminlogin', 15, 15 * 60 * 1000), async (req, res) => {
  const { phone, password, deviceFingerprint } = req.body;
  const ipAddress = req.ip; // vraie adresse IP, jamais celle envoyée par le navigateur

  if (await security.isBlocked(ipAddress, req.deviceKey)) {
    return res.status(403).json({ error: 'Accès bloqué.' });
  }

  // Numéro de l'administrateur écrit de n'importe quelle façon (0823…, +243 823…, 243823…).
  const adminTail = extrasRoutes.phoneTail(phone);
  const phoneRow = await db.query(
    `SELECT admin_id FROM admin_phone_numbers WHERE phone = $1 OR phone = $2
        OR ($3::text IS NOT NULL AND right(regexp_replace(phone, '[^0-9]', '', 'g'), length($3)) = $3)
     ORDER BY (phone = $1) DESC LIMIT 1`, [phone, extrasRoutes.normalizePhone(phone, 'CD'), adminTail]);
  const admin = phoneRow ? await db.query('SELECT * FROM admins WHERE id = $1', [phoneRow.admin_id]) : null;
  const passwordOk = admin && (await bcrypt.compare(password, admin.password_hash));

  await db.query(
    'INSERT INTO admin_login_attempts (phone_attempted, ip_address, device_fingerprint, success) VALUES ($1, $2, $3, $4)',
    [phone, ipAddress, deviceFingerprint, !!passwordOk]
  );
  if (!passwordOk) await security.log('admin_connexion_echouee', 'critique', { identifier: phone, ip: ipAddress, req, detail: `Mot de passe administrateur faux (numéro ${String(phone || '').slice(0, 20)})` });

  if (!passwordOk) {
    const recentFailures = await db.query(
      "SELECT COUNT(*) FROM admin_login_attempts WHERE ip_address = $1 AND success = FALSE AND created_at > now() - interval '15 minutes'",
      [ipAddress]
    );
    if (recentFailures?.count >= 3) {
      const alertCode = crypto.randomInt(100000, 999999).toString();
      const alertHash = await bcrypt.hash(alertCode, 10);
      const alert = await db.query(
        'INSERT INTO admin_security_alerts (ip_address, device_fingerprint, confirmation_code_hash) VALUES ($1, $2, $3) RETURNING id',
        [ipAddress, deviceFingerprint, alertHash]
      );
      if (SMS_PROVIDER_CONNECTED) {
        const allAdminPhones = await db.all('SELECT phone FROM admin_phone_numbers');
        for (const row of allAdminPhones) {
          try {
            await sendSmsReal(row.phone, `Eaji — tentative de connexion suspecte sur le compte admin (ref. ${alert.id.slice(0, 8)}). Code pour bloquer la source : ${alertCode}`);
          } catch (e) {
            console.error('Échec envoi SMS alerte sécurité :', e.message);
          }
        }
      } else {
        console.warn(`⚠️ Mode test — code de blocage de sécurité (alerte ${alert.id}) : ${alertCode}`);
      }
    }
    return res.status(401).json({ error: 'Identifiants refusés.' });
  }

  // Administrateur principal : code envoyé dans sa boîte mail, ou empreinte digitale de son téléphone.
  if (admin.status !== 'actif') return res.status(401).json({ error: 'Identifiants refusés.' });
  if (admin.role === 'admin_principal') return res.json(await adminSecure.startPrincipal(admin, req, phone));
  // Administrateur secondaire : code par email (ou SMS), jamais à l'écran.
  const sent = await sendAdminVerificationCode(admin, phone, req);
  if (sent && sent.devCode) return res.json({ adminId: admin.id, channel: 'ecran', devCode: sent.devCode, message: sent.message });
  if (!sent) return res.status(403).json({ error: "Impossible d'envoyer ton code de connexion : demande à l'administrateur principal d'enregistrer ton email (onglet Administrateurs)." });
  res.json({ adminId: admin.id, channel: sent.channel, message: sent.message });
});

app.post('/api/admin/auth/login/verify-2fa', rateLimit('adminotp', 15, 15 * 60 * 1000), async (req, res) => {
  const adminId = String(req.body.adminId || '');
  const typed = String(req.body.code || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(adminId) || !typed) return res.status(401).json({ error: 'Code invalide ou expiré.' });
  const record = await db.query(
    'SELECT * FROM admin_verifications WHERE admin_id = $1 AND verified = FALSE ORDER BY created_at DESC LIMIT 1', [adminId]);
  // 5 essais au plus par code, 10 minutes : impossible de deviner le code.
  if (!record || new Date() > new Date(record.expires_at) || Number(record.attempts || 0) >= 5) {
    return res.status(401).json({ error: 'Code expiré : recommence avec ton mot de passe.' });
  }
  const admin = await db.query("SELECT id, role, name, token_version FROM admins WHERE id = $1 AND status = 'actif'", [adminId]);
  if (!admin) return res.status(401).json({ error: 'Code invalide ou expiré.' });
  // Administrateur principal : la clé de secours (ADMIN_RECOVERY_KEY) remplace le code si l'email ne marche pas.
  const key = adminAuth.recoveryKey();
  const byKey = admin.role === 'admin_principal' && key && typed.length >= 16 && adminAuth.sameSecret(typed, key);
  const ok = byKey || (record.kind !== 'cle' && /^\d{6}$/.test(typed) && await bcrypt.compare(typed, record.code_hash));
  if (!ok) {
    await db.query('UPDATE admin_verifications SET attempts = attempts + 1 WHERE id = $1', [record.id]);
    await security.log('admin_code_faux', 'critique', { ip: req.ip, req, detail: `Code (ou clé de secours) faux pour l'administrateur ${admin.name}.` }).catch(() => {});
    return res.status(401).json({ error: `Code invalide (essais restants : ${Math.max(0, 4 - Number(record.attempts || 0))}).` });
  }
  await db.query('UPDATE admin_verifications SET verified = TRUE WHERE admin_id = $1 AND verified = FALSE', [adminId]);
  await adminSecure.rememberAdminDevice(adminId, req);
  if (byKey) await security.log('admin_cle_secours', 'alerte', { ip: req.ip, detail: 'Connexion de l\'administrateur principal avec la clé de secours.' }).catch(() => {});
  res.json({ token: adminAuth.adminToken(signSessionToken, admin, { keep: req.body.keep === true }), adminId, role: admin.role });
});
// Session administrateur : elle reste ouverte tant qu'on s'en sert (la page demande un jeton neuf), même en fermant et rouvrant la page,
// et se ferme après 30 minutes sans rien toucher. Le mot de passe est redemandé au plus tard après 12 heures.
app.post('/api/admin/auth/renew', async (req, res) => {
  try {
    const admin = await authenticateAdminToken(req);
    const data = decodeSessionToken(req.headers.authorization.replace('Bearer ', ''));
    const since = Number(data.since) || data.exp - adminAuth.PRINCIPAL_TTL_MS; // (jeton d'avant cette mise à jour : 12 heures)
    if (Date.now() - since > adminAuth.PRINCIPAL_TTL_MS - 60000) return res.status(401).json({ code: 'admin_fin', error: 'Connexion ouverte depuis 12 heures : par sécurité, reconnecte-toi.' });
    res.json({ token: adminAuth.adminToken(signSessionToken, admin, { keep: true, since }) });
  } catch (e) { res.status(e.status || 401).json({ error: e.message }); }
});

// Code d'un administrateur secondaire : par email (enregistré par l'administrateur principal), sinon par SMS.
// Jamais affiché à l'écran. Renvoie null si aucun envoi n'a marché.
async function sendAdminVerificationCode(admin, phone, req = null) {
  const code = await adminSecure.newCode(admin.id);
  if (admin.email && await trySendEmail(admin.email, 'Eaji Admin — code de connexion', `Ton code de connexion au tableau d'administration Eaji : ${code} (valable 10 minutes).\n\nSi ce n'est pas toi, préviens tout de suite l'administrateur principal.`)) {
    return { channel: 'email', message: `Code envoyé à ${maskEmail(admin.email)}.` };
  }
  if (SMS_PROVIDER_CONNECTED && phone && await sendSmsReal(phone, `Eaji Admin — ton code de vérification : ${code} (valable 10 minutes).`).then(() => true, () => false)) {
    return { channel: 'sms', message: 'Code envoyé par SMS.' };
  }
  // Appareil où il s'est déjà connecté : code affiché (personne bloqué). Appareil inconnu : refusé.
  if (await adminSecure.knownAdminDevice(admin.id, req)) return { channel: 'ecran', devCode: code, message: 'Cet appareil est déjà connu : voici ton code.' };
  return null;
}

// ==================== PROTECTION RENFORCÉE DU COMPTE ADMIN ====================
// Rappel honnête : aucune mesure ne rend un compte "inviolable" à 100% — ce qui
// suit empile plusieurs couches (détection, alerte humaine, blocage) plutôt que
// de prétendre à une sécurité absolue.

// Jimmy Komba confirme par le code reçu par SMS pour bloquer définitivement
// la source d'une tentative suspecte.
app.post('/api/admin/security/confirm-block', async (req, res) => {
  const { alertId, code } = req.body;
  const alert = await db.query(
    'SELECT * FROM admin_security_alerts WHERE id = $1 AND confirmed_block = FALSE',
    [alertId]
  );
  if (!alert || !(await bcrypt.compare(code, alert.confirmation_code_hash))) {
    return res.status(400).json({ error: 'Code invalide.' });
  }
  await db.query('UPDATE admin_security_alerts SET confirmed_block = TRUE WHERE id = $1', [alert.id]);
  await db.query(
    "INSERT INTO security_blocklist (ip_address, device_fingerprint, reason, real_ip) VALUES ($1, $2, 'tentative suspecte sur le compte administrateur', TRUE)",
    [blockKey(alert.ip_address), alert.device_fingerprint]
  );
  res.json({ blocked: true });
});

// Gestionnaire d'erreurs final (doit rester après toutes les routes).
app.use((err, req, res, next) => {
  // Adresse mal formée (robots qui testent des adresses comme « /%c0 ») : simple refus, pas une panne du serveur.
  if (err && (err instanceof URIError || /Failed to decode param/i.test(String(err.message || '')))) {
    if (res.headersSent) return next(err);
    return res.status(400).json({ error: 'Adresse invalide.' });
  }
  console.error('[Eaji] Erreur sur', req.method, req.path, '→', err.message);
  if (res.headersSent) return next(err);
  if (err && err.code === '22P02') {
    return res.status(400).json({ error: 'Identifiant invalide.' });
  }
  if (err && err.code === '23505') {
    return res.status(409).json({ error: 'Cet email ou ce numéro de téléphone est déjà utilisé.' });
  }
  res.status(500).json({ error: 'Erreur du serveur. Réessaie dans un instant.' });
});

process.on('unhandledRejection', (reason) => {
  console.error('[Eaji] Erreur non gérée :', reason);
});

module.exports = app;
