export const posConnectorIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const posConnectorPreferenceChanged = 'surirent:pos-connector-preference-changed';

export function posConnectorPreferenceKey(companyId) {
  return typeof companyId === 'string' && companyId.trim() === companyId && companyId
    ? `surirent.pos.connectorPreference:${companyId}` : null;
}
