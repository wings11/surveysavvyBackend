import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import pkg from 'pg';
import pino from 'pino';
import { rateLimitFlexible } from './util/rate.js';
import { verifyWorldId, verifyWorldIdLogin } from './worldid/verify.js';
import { computeRankLevel, RANK_THRESHOLDS, rankName } from './util/rank.js';
import { pointsForGoal } from './util/points.js';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { z } from 'zod';
import { RateLimiterMemory } from 'rate-limiter-flexible';

dotenv.config();
const { Pool } = pkg;
if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
if(!process.env.JWT_SECRET) throw new Error('JWT_SECRET required');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: parseInt(process.env.PG_POOL_MAX||'10',10) });
const app = express();
const log = pino({ transport: { target: 'pino-pretty' } });

// Simple login rate limiter (per IP) for worldid-login
const loginLimiter = new RateLimiterMemory({ points: parseInt(process.env.RATE_LOGIN_PER_MINUTE||'10',10), duration:60 });

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));
app.use(express.json());
// TEMP: Allow all origins (unsafe for production). Remove once you lock down frontend domains.
app.use(cors({ origin: true }));
// rate limit middleware
app.use(rateLimitFlexible());

// JWT auth expecting WORLD_ID origin only
function authMiddleware(req,res,next){
  const auth = req.headers.authorization;
  if(!auth){ return res.status(401).json({error:'missing auth'}); }
  try {
    const token = auth.replace('Bearer ','');
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if(payload.auth !== 'WORLD_ID') return res.status(401).json({error:'invalid auth source'});
    req.user = payload;
    next();
  } catch(e){ return res.status(401).json({error:'invalid token'}); }
}

app.get('/health', (_,res)=>res.json({ok:true}));

// Public config (safe constants)
app.get('/api/config', (_,res)=>{
  res.json({
    maxSurveyGoal: parseInt(process.env.MAX_SURVEY_GOAL||'3000',10),
    helpPointsDailyCap: parseInt(process.env.HELP_POINTS_DAILY_CAP||'500',10),
    weeklyPurchasePoints: parseInt(process.env.PURCHASE_WEEKLY_POINTS||'10',10),
    ranks: RANK_THRESHOLDS.map(r=>({ level: r.level, min: r.min, name: rankName(r.level) }))
  });
});

// Rank list explicit endpoint
app.get('/api/ranks', (_,res)=>{
  res.json(RANK_THRESHOLDS.map(r=>({ level: r.level, min: r.min, name: rankName(r.level) })));
});

// Dev login removed: only World ID sign-in supported.

// World ID login route production-ready: uses user_identities mapping
app.post('/api/auth/worldid-login', async (req,res)=>{
  try { await loginLimiter.consume(req.ip); } catch { return res.status(429).json({error:'rate'}); }
  const client = await pool.connect();
  try {
    const proof = req.body?.proof;
    if(!proof) return res.status(400).json({error:'missing proof'});
    const { nullifier_hash } = await verifyWorldIdLogin(proof);
    let userId;
    const existing = await client.query('SELECT user_id FROM user_identities WHERE world_nullifier_hash=$1',[nullifier_hash]);
    if(existing.rowCount===0){
      await client.query('BEGIN');
      userId = uuidv4();
      await client.query('INSERT INTO users(id) VALUES($1)',[userId]);
      await client.query("INSERT INTO user_identities(user_id, identity_type, world_nullifier_hash) VALUES($1,'WORLD_ID',$2)",[userId, nullifier_hash]);
      await client.query('COMMIT');
    } else {
      userId = existing.rows[0].user_id;
    }
  const token = jwt.sign({ userId, auth:'WORLD_ID' }, process.env.JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, userId, auth:'WORLD_ID' });
  } catch(e){
    log.error(e); if(e.message.includes('verification')) return res.status(400).json({error:'verification_failed'}); return res.status(500).json({error:'auth_internal'});
  } finally { client.release(); }
});

// Create survey
app.post('/api/surveys', authMiddleware, async (req,res)=>{
  const schema = z.object({
    description: z.string().min(5).max(2000),
    target_url: z.string().url(),
    goal_count: z.number().int().min(1).max(parseInt(process.env.MAX_SURVEY_GOAL||'3000',10))
  });
  const parsed = schema.safeParse(req.body);
  if(!parsed.success){ return res.status(400).json({error:'invalid_input', details: parsed.error.flatten()}); }
  const { description, target_url, goal_count } = parsed.data;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query('SELECT active_survey_id FROM users WHERE id=$1 FOR UPDATE',[req.user.userId]);
    if(u.rowCount===0) { await client.query('ROLLBACK'); return res.status(404).json({error:'user not found'});}    
    if(u.rows[0].active_survey_id) { await client.query('ROLLBACK'); return res.status(409).json({error:'active survey exists'});}    
    const surveyId = uuidv4();
    await client.query('INSERT INTO surveys(id, owner_user_id, description, target_url, goal_count) VALUES($1,$2,$3,$4,$5)', [surveyId, req.user.userId, description, target_url, goal_count]);
    await client.query('UPDATE users SET active_survey_id=$1 WHERE id=$2',[surveyId, req.user.userId]);
    await client.query('COMMIT');
    res.json({ id: surveyId });
  } catch(e){ await client.query('ROLLBACK'); log.error(e); res.status(500).json({error:'internal'}); } finally { client.release(); }
});

// List surveys (OPEN only) with ordering by owner rank then completion ratio
app.get('/api/surveys', async (req,res)=>{
  const client = await pool.connect();
  try {
    const { limit=20 } = req.query;
    const lim = Math.min(parseInt(limit,10)||20, 100);
    const q = `SELECT s.id, s.description, s.goal_count, s.verified_count, s.created_at, u.rank_level,
               (CASE WHEN s.goal_count>0 THEN (s.verified_count::decimal / s.goal_count) ELSE 0 END) AS completion_ratio
               FROM surveys s
               JOIN users u ON u.id = s.owner_user_id
               WHERE s.status='OPEN'
               ORDER BY u.rank_level DESC, completion_ratio ASC, s.created_at ASC
               LIMIT $1`;
    const r = await client.query(q, [lim]);
    res.json({ items: r.rows });
  } finally { client.release(); }
});

// Survey detail (public)
app.get('/api/surveys/:id', async (req,res)=>{
  const client = await pool.connect();
  try {
    const r = await client.query(`SELECT s.*, u.rank_level FROM surveys s JOIN users u ON u.id=s.owner_user_id WHERE s.id=$1`, [req.params.id]);
    if(r.rowCount===0) return res.status(404).json({error:'not found'});
    // Hide target_url until completion? For now we expose only after verification: return masked
    const row = r.rows[0];
    delete row.target_url; // keep private to prevent bypass (use redirect endpoint concept later)
    res.json(row);
  } finally { client.release(); }
});

// Delete survey
app.delete('/api/surveys/:id', authMiddleware, async (req,res)=>{
  const surveyId = req.params.id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT owner_user_id, status FROM surveys WHERE id=$1 FOR UPDATE',[surveyId]);
    if(r.rowCount===0){ await client.query('ROLLBACK'); return res.status(404).json({error:'not found'});}    
    const row = r.rows[0];
    if(row.owner_user_id !== req.user.userId){ await client.query('ROLLBACK'); return res.status(403).json({error:'forbidden'});}    
    if(row.status !== 'OPEN'){ await client.query('ROLLBACK'); return res.status(409).json({error:'not open'});}    
    await client.query("UPDATE surveys SET status='DELETED' WHERE id=$1",[surveyId]);
    await client.query('UPDATE users SET active_survey_id=NULL WHERE id=$1',[req.user.userId]);
    await client.query('COMMIT');
    res.json({ deleted:true });
  } catch(e){ await client.query('ROLLBACK'); log.error(e); res.status(500).json({error:'internal'});} finally { client.release(); }
});

// Verify click & award points
app.post('/api/surveys/:id/verify', authMiddleware, async (req,res)=>{
  const surveyId = req.params.id;
  const { proof } = req.body; // placeholder structure
  if(!proof) return res.status(400).json({error:'missing proof'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = await client.query('SELECT * FROM surveys WHERE id=$1 FOR UPDATE',[surveyId]);
    if(s.rowCount===0){ await client.query('ROLLBACK'); return res.status(404).json({error:'survey not found'});}    
    const survey = s.rows[0];
    if(survey.status !== 'OPEN'){ await client.query('ROLLBACK'); return res.status(410).json({error:'survey closed'});}    
    if(survey.owner_user_id === req.user.userId){ await client.query('ROLLBACK'); return res.status(403).json({error:'owner cannot help own survey'});}    

    // Simulated world id verification (replace with real API call)
    const { nullifier_hash } = await verifyWorldId(proof, surveyId);

    // Attempt insert verification
    try {
      await client.query('INSERT INTO survey_verifications(id, survey_id, helper_user_id, world_nullifier_hash) VALUES($1,$2,$3,$4)', [uuidv4(), surveyId, req.user.userId, nullifier_hash]);
    } catch(err){
      if(err.code === '23505'){ // unique violation
        await client.query('ROLLBACK');
        return res.json({ status:'duplicate', progress: survey.verified_count, goal: survey.goal_count });
      }
      throw err;
    }

    // Increment count
    const updated = await client.query('UPDATE surveys SET verified_count = verified_count + 1 WHERE id=$1 RETURNING verified_count, goal_count',[surveyId]);
    const { verified_count, goal_count } = updated.rows[0];

    // Points awarding with daily cap check
    const points = pointsForGoal(goal_count);
    // daily cap: sum of today help points
    const dayAgg = await client.query("SELECT COALESCE(SUM(points_awarded),0) AS pts FROM helper_points_transactions WHERE user_id=$1 AND type='HELP' AND created_at::date = CURRENT_DATE", [req.user.userId]);
    const todayPts = parseInt(dayAgg.rows[0].pts,10);
    let awarded = 0;
    if(todayPts < (parseInt(process.env.HELP_POINTS_DAILY_CAP||'500',10))){
      awarded = Math.min(points, (parseInt(process.env.HELP_POINTS_DAILY_CAP||'500',10) - todayPts));
      if(awarded>0){
        await client.query('INSERT INTO helper_points_transactions(id,user_id,survey_id,type,points_awarded) VALUES($1,$2,$3,$4,$5)', [uuidv4(), req.user.userId, surveyId, 'HELP', awarded]);
        const u = await client.query('UPDATE users SET points = points + $1 WHERE id=$2 RETURNING points',[awarded, req.user.userId]);
        const newPoints = u.rows[0].points;
        // recompute rank
        const newRank = computeRankLevel(newPoints);
        await client.query('UPDATE users SET rank_level=$1 WHERE id=$2',[newRank, req.user.userId]);
      }
    }

    let completion=false;
    if(verified_count >= goal_count){
      await client.query("UPDATE surveys SET status='COMPLETED', completed_at=now() WHERE id=$1",[surveyId]);
      await client.query('UPDATE users SET active_survey_id=NULL WHERE id=$1',[survey.owner_user_id]);
      completion = true;
    }

    await client.query('COMMIT');
    // create short-lived redirect token
    const tokenStr = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now()+60*1000);
    // insert outside transaction (no critical state) - acceptable; if fails user can re-verify to regenerate
    try {
      const c2 = await pool.connect();
      await c2.query('INSERT INTO survey_redirect_tokens(id,survey_id,helper_user_id,token,expires_at) VALUES($1,$2,$3,$4,$5)', [uuidv4(), surveyId, req.user.userId, tokenStr, expiresAt]);
      c2.release();
    } catch(err){ log.warn({err}, 'redirect token insert failed'); }
    res.json({ status:'counted', progress: verified_count, goal: goal_count, awarded_points: awarded, completed: completion, redirect_token: tokenStr });
  } catch(e){ await client.query('ROLLBACK'); log.error(e); res.status(500).json({error:'internal'});} finally { client.release(); }
});

// Redeem redirect token to get real target URL
app.post('/api/surveys/redeem', authMiddleware, async (req,res)=>{
  const { token } = req.body||{};
  if(!token) return res.status(400).json({error:'missing token'});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT t.id, s.target_url FROM survey_redirect_tokens t JOIN surveys s ON s.id=t.survey_id WHERE t.token=$1 AND t.helper_user_id=$2 AND t.used=false AND t.expires_at > now() FOR UPDATE',[token, req.user.userId]);
    if(r.rowCount===0){ await client.query('ROLLBACK'); return res.status(404).json({error:'invalid_or_expired'});}    
    const { id, target_url } = r.rows[0];
    await client.query('UPDATE survey_redirect_tokens SET used=true WHERE id=$1',[id]);
    await client.query('COMMIT');
    res.json({ url: target_url });
  } catch(e){ await client.query('ROLLBACK'); log.error(e); res.status(500).json({error:'internal'});} finally { client.release(); }
});

// Weekly purchase (10 points per week)
app.post('/api/points/purchase-weekly', authMiddleware, async (req,res)=>{
  const weeklyAmount = parseInt(process.env.PURCHASE_WEEKLY_POINTS||'10',10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query('SELECT id, last_weekly_purchase_at, points FROM users WHERE id=$1 FOR UPDATE',[req.user.userId]);
    if(u.rowCount===0){ await client.query('ROLLBACK'); return res.status(404).json({error:'user not found'});}    
    const user = u.rows[0];
    if(user.last_weekly_purchase_at){
      const last = new Date(user.last_weekly_purchase_at);
      const now = new Date();
      const diffDays = (now - last)/(1000*60*60*24);
      if(diffDays < 7){ await client.query('ROLLBACK'); return res.status(429).json({error:'already purchased this week'});}    
    }
    // Simulate payment success (integrate real WLD payment later)
    await client.query('INSERT INTO helper_points_transactions(id,user_id,type,points_awarded) VALUES($1,$2,$3,$4)', [uuidv4(), req.user.userId, 'PURCHASE', weeklyAmount]);
    const newPointsRes = await client.query('UPDATE users SET points = points + $1, last_weekly_purchase_at=now() WHERE id=$2 RETURNING points',[weeklyAmount, req.user.userId]);
    const newPts = newPointsRes.rows[0].points;
    const newRank = computeRankLevel(newPts);
    await client.query('UPDATE users SET rank_level=$1 WHERE id=$2',[newRank, req.user.userId]);
    await client.query('COMMIT');
    res.json({ purchased: weeklyAmount, total_points: newPts, rank_level: newRank });
  } catch(e){ await client.query('ROLLBACK'); log.error(e); res.status(500).json({error:'internal'});} finally { client.release(); }
});

// Get current user
app.get('/api/users/me', authMiddleware, async (req,res)=>{
  const client = await pool.connect();
  try {
    const r = await client.query('SELECT id, points, rank_level, active_survey_id FROM users WHERE id=$1',[req.user.userId]);
    if(r.rowCount===0) return res.status(404).json({error:'not found'});
    res.json(r.rows[0]);
  } finally { client.release(); }
});

const port = process.env.PORT || 4000;
const server = app.listen(port, ()=> log.info(`backend listening on ${port}`));

// Global error handler fallback
// (must be after routes)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next)=>{
  log.error(err, 'unhandled');
  res.status(500).json({error:'unhandled'});
});

function shutdown(signal){
  log.info(`${signal} received, shutting down`);
  server.close(()=>{
    pool.end(()=> process.exit(0));
  });
  setTimeout(()=> process.exit(1), 10000).unref();
}
['SIGINT','SIGTERM'].forEach(sig=> process.on(sig, ()=> shutdown(sig)));
