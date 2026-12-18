import { crmOperationErrorResponse } from "@/lib/crm/api";
import { IcpValidationError } from "./icp";

/** Error → response for the /api/scoring routes: ICP validation is a 400, the rest maps like the CRM's. */
export function scoringErrorResponse(error: unknown): Response {
  if (error instanceof IcpValidationError) {
    return Response.json({ error: error.message, code: "VALIDATION_ERROR" }, { status: 400 });
  }
  return crmOperationErrorResponse(error);
}
