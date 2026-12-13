import crypto from 'node:crypto';
import { env } from '../config/env.js';

export type WasherActionStatus = 'em_deslocamento' | 'concluido';

export function signActionToken(osCode: string, status: WasherActionStatus): string {
  return crypto
    .createHmac('sha256', env.actionLinkSecret)
    .update(`${osCode}:${status}`)
    .digest('hex')
    .slice(0, 24);
}

export function verifyActionToken(
  osCode: string,
  status: WasherActionStatus,
  token: string
): boolean {
  if (!token) return false;
  const expected = signActionToken(osCode, status);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(String(token), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

export function buildWasherActionLinks(osCode: string): {
  aCaminhoUrl: string;
  concluirUrl: string;
  aCaminhoShielded: string;
  concluirShielded: string;
} {
  const tokenACaminho = signActionToken(osCode, 'em_deslocamento');
  const tokenConcluir = signActionToken(osCode, 'concluido');

  const aCaminhoUrl = `${env.baseUrl}/api/os/${encodeURIComponent(osCode)}/action?status=em_deslocamento&token=${tokenACaminho}`;
  const concluirUrl = `${env.baseUrl}/api/os/${encodeURIComponent(osCode)}/action?status=concluido&token=${tokenConcluir}`;

  return {
    aCaminhoUrl,
    concluirUrl,
    // Links blindados com <...> conforme SPEC.md para não quebrar no Google Agenda/e-mail
    aCaminhoShielded: `<${aCaminhoUrl}>`,
    concluirShielded: `<${concluirUrl}>`,
  };
}
