import type { NextRequest } from "next/server";

import { handleSiteCmsSubmissionWithdrawal, handleSiteCmsSubmit } from "@/lib/site-cms-submission-route";

export async function POST(request: NextRequest) {
  return handleSiteCmsSubmit(request, "navigation");
}

export async function DELETE(request: NextRequest) {
  return handleSiteCmsSubmissionWithdrawal(request, "navigation");
}
