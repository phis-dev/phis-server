import type { NextRequest } from "next/server";

import { handleSiteCmsSubmissionWithdrawal, handleSiteCmsSubmit } from "@/lib/site-cms-submission-route";

export async function POST(request: NextRequest) {
  return handleSiteCmsSubmit(request, "modules");
}

export async function DELETE(request: NextRequest) {
  return handleSiteCmsSubmissionWithdrawal(request, "modules");
}
