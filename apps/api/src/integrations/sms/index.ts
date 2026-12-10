// SMS gateway adapter (MSG91 or Gupshup, undecided). Blocked on DLT sender ID + template registration.
export async function sendOtpSms(_phone: string, _code: string): Promise<void> {
  throw new Error('SMS gateway not wired yet (DLT pending); set DEV_FIXED_OTP outside production');
}
