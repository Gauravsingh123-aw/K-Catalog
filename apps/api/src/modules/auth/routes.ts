import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { otpSendBody, otpSendResponse, otpVerifyBody, otpVerifyResponse, refreshBody, refreshResponse } from '@kisan/contracts';
import { OTP_TTL_SEC, sendOtp, verifyOtp } from './otp';
import { issueTokens, rotateRefresh } from './tokens';
import { findOrCreateSeller, toSeller } from '../sellers/repo';
import { saveDgSession } from '../../integrations/digicatalog/session';

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/v1/auth/otp/send', { schema: { body: otpSendBody, response: { 200: otpSendResponse } } }, async (req) => {
    await sendOtp(req.body.phone, req.body.deviceId, req.ip);
    return { expiresInSec: OTP_TTL_SEC };
  });

  app.post('/v1/auth/otp/verify', { schema: { body: otpVerifyBody, response: { 200: otpVerifyResponse } } }, async (req) => {
    const { phone, deviceId, otp, language } = req.body;
    const dg = await verifyOtp(phone, deviceId, otp);
    const { seller, isNew } = await findOrCreateSeller(phone, dg.tenantId, language);
    await saveDgSession(seller.id, dg.tokens); // stays in the backend; the app gets only our tokens
    return { ...(await issueTokens(seller.id, deviceId)), seller: toSeller(seller), isNewSeller: isNew };
  });

  app.post('/v1/auth/refresh', { schema: { body: refreshBody, response: { 200: refreshResponse } } }, async (req) =>
    rotateRefresh(req.body.refreshToken, req.body.deviceId),
  );
};
