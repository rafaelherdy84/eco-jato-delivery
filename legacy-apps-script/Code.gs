/**
 * =============================================================================
 * ECO JATO DELIVERY — LEGACY GOOGLE APPS SCRIPT (REFERÊNCIA / PONTE)
 * =============================================================================
 * Este arquivo documenta o contrato exato da planilha "Eco Jato - Gestão Operacional"
 * para manter 100% de compatibilidade durante a migração para o backend Node/TS.
 *
 * Abas esperadas na planilha:
 *  - Agendamentos (Colunas A a R):
 *    A: ID_OS | B: Data_Criacao | C: Data_Servico | D: Horario | E: Cliente_Nome |
 *    F: Cliente_Whats | G: Endereco | H: Veiculo | I: Placa | J: Servico |
 *    K: Valor_Total | L: Status_Pagamento | M: Unidade_Moto | N: Comissao_Lavador |
 *    O: Status_OS | P: MP_Payment_ID | Q: Cupom_Aplicado | R: Extras_Adicionais
 *  - Bloqueios (Colunas A a C): Data (AAAA-MM-DD) | Periodo | Motivo
 *  - Cupons (Colunas A a D): Codigo | Tipo | Valor | Status
 *  - Lavadores (Colunas A a J): ID_Moto | Nome | Sobrenome | Telefone | Moto_Modelo | Cor | Placa | Foto_URL | Status | Email
 */

var ECOJATO_TZ = 'America/Belem';
var ECOJATO_META_SALARIO_FIXO = 50;
var ECOJATO_SLOTS = ['08:00', '09:30', '11:00', '13:30', '15:00', '16:30', '18:00'];

function normalizeDateISOGAS_(input) {
  if (input instanceof Date) {
    return Utilities.formatDate(input, ECOJATO_TZ, 'yyyy-MM-dd');
  }
  var s = String(input || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  var br = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (br) {
    return br[3] + '-' + ('0' + br[2]).slice(-2) + '-' + ('0' + br[1]).slice(-2);
  }
  return s;
}

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || 'health';
  if (action === 'health') {
    return ContentService.createTextOutput(
      JSON.stringify({ ok: true, service: 'eco-jato-legacy-gas', timezone: ECOJATO_TZ })
    ).setMimeType(ContentService.MimeType.JSON);
  }

  return ContentService.createTextOutput(
    JSON.stringify({
      ok: true,
      note: 'Operação migrada para o Backend Node.js/TypeScript em backend/src/server.ts',
    })
  ).setMimeType(ContentService.MimeType.JSON);
}
