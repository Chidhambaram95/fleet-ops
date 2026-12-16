import { BankAlertsPage } from "@/components/bank/BankAlertsPage";
import { AccessMessage } from "@/app/(app)/editorAccess";
import { companyAccess } from "@/app/(app)/moduleAccess";

/** Bank alerts are for the company's owners and admins only; the database enforces the same. */
export default async function CompanyBankRoute() {
  const access = await companyAccess();
  if (!access.membership) {
    return <AccessMessage message={access.message} link={access.link} />;
  }
  if (access.membership.role !== "admin") {
    return <AccessMessage message="Only the company's admins can see bank alerts." />;
  }
  return <BankAlertsPage organizationId={access.membership.organizationId} />;
}
