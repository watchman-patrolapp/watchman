import PageHeader from "../components/layout/PageHeader";
import PlayIntegrityPanel from "../components/admin/PlayIntegrityPanel";

export default function AdminPlayIntegrity() {
  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        <PageHeader title="🛡️ Play Integrity Verdicts" backTo="/admin" backLabel="← Admin Dashboard" />
        <div className="bg-white dark:bg-gray-800 rounded-xl p-5 shadow">
          <PlayIntegrityPanel />
        </div>
      </div>
    </div>
  );
}
