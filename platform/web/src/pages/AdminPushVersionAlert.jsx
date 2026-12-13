import PageHeader from "../components/layout/PageHeader";
import AppUpdatePushPanel from "../components/admin/AppUpdatePushPanel";

export default function AdminPushVersionAlert() {
  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 p-6">
      <div className="max-w-4xl mx-auto space-y-6">
        <PageHeader title="📣 Push New Version Alert" backTo="/admin" backLabel="← Admin Dashboard" />
        <div className="bg-white dark:bg-gray-800 rounded-xl p-5 shadow">
          <AppUpdatePushPanel />
        </div>
      </div>
    </div>
  );
}
