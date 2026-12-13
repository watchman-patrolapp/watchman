import PageHeader from "../components/layout/PageHeader";
import CountriesAdminSection from "../components/admin/CountriesAdminSection";

export default function AdminCountries() {
  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900 p-6">
      <div className="max-w-4xl mx-auto space-y-6">
        <PageHeader title="🌍 Countries" backTo="/admin" backLabel="← Admin Dashboard" />
        <div className="bg-white dark:bg-gray-800 rounded-xl p-5 shadow">
          <CountriesAdminSection />
        </div>
      </div>
    </div>
  );
}
