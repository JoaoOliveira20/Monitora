export { redactSensitiveText } from "../security/redaction.js";

export interface NotifierResult {
  success: boolean;
  error?: string;
  permanent?: boolean;
  retryAfterMs?: number;
}
