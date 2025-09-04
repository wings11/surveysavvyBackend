// Placeholder world ID verification. Replace with actual API POST to Worldcoin.
import axios from 'axios';
import { z } from 'zod';

const proofSchema = z.object({
  merkle_root: z.string().regex(/^[0-9a-fA-F]+$/).min(64),
  nullifier_hash: z.string().regex(/^[0-9a-fA-F]+$/).min(64),
  proof: z.string(),
  credential_type: z.string().optional(), // backwards compat
  verification_level: z.string().optional(),
  signal: z.string().optional()
});

function buildAction(surveyId){
  if(surveyId){
    return `${process.env.WORLDCOIN_ACTION_NAMESPACE||'survey'}:${surveyId}`;
  }
  return process.env.WORLDCOIN_LOGIN_ACTION || 'login';
}

async function callVerify(body){
  if(!process.env.WORLDCOIN_API_BASE) throw new Error('WORLDCOIN_API_BASE missing');
  if(!process.env.WORLDCOIN_APP_ID) throw new Error('WORLDCOIN_APP_ID missing');
  const url = `${process.env.WORLDCOIN_API_BASE.replace(/\/$/, '')}/verify`;
  const resp = await axios.post(url, body, { timeout: 10000 });
  if(!resp.data || resp.data.success !== true){
    throw new Error('verification_failed');
  }
  return resp.data;
}

export async function verifyWorldId(proofPayload, surveyId){
  const bypass = process.env.WORLDCOIN_BYPASS === '1';
  const action = buildAction(surveyId);
  if(bypass){
    // Trust provided nullifier_hash in bypass mode ONLY for local dev.
    const parsed = proofSchema.safeParse(proofPayload);
    if(!parsed.success) throw new Error('invalid_proof_payload');
    return { nullifier_hash: parsed.data.nullifier_hash, bypass:true };
  }
  const parsed = proofSchema.safeParse(proofPayload);
  if(!parsed.success) throw new Error('invalid_proof_payload');
  const baseBody = {
    app_id: process.env.WORLDCOIN_APP_ID,
    action,
    merkle_root: parsed.data.merkle_root,
    nullifier_hash: parsed.data.nullifier_hash,
    proof: parsed.data.proof,
    signal: parsed.data.signal,
    credential_type: parsed.data.credential_type,
    verification_level: parsed.data.verification_level
  };
  const data = await callVerify(baseBody);
  // Double check returned nullifier matches request to avoid substitution
  if(data.nullifier_hash && data.nullifier_hash !== parsed.data.nullifier_hash){
    throw new Error('nullifier_mismatch');
  }
  return { nullifier_hash: parsed.data.nullifier_hash };
}

export async function verifyWorldIdLogin(proofPayload){
  return verifyWorldId(proofPayload, null);
}
