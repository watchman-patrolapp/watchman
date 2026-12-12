import { useState, useEffect, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../auth/useAuth";
import { hasHydratedAppRole } from "../auth/appRole";
import { canAccessAdminPanel } from "../auth/staffRoles";
import { supabase } from "../supabase/client";
import toast from "../utils/notify";
import { FaArrowLeft, FaFileExcel, FaFilter, FaTimes } from "react-icons/fa";
import ThemeToggle from "../components/ThemeToggle";
import BrandedLoader from "../components/layout/BrandedLoader";
import { useScopedOrganization } from "../utils/organizationScope";
import { formatWatchDateTime, watchDayStamp } from "../utils/watchTime";
import { useChatMediaSrc } from "../utils/privateMedia";

const PAGE_SIZE = 50;

function messageTypeLabel(type) {
  switch (type) {
    case 'image':
      return 'Image';
    case 'voice':
      return 'Voice';
    case 'location':
      return 'Location';
    default:
      return 'Text';
  }
}

function LogMessageCell({ m }) {
  const type = m.type || 'text';
  // Stored refs are object paths or legacy public URLs; sign chat-media at
  // display time (the Excel export below keeps the stored ref as-is).
  const signedMediaUrl = useChatMediaSrc(m.media_url);

  if (type === 'image') {
    if (!m.media_url) {
      return <span className="italic text-amber-600 dark:text-amber-400">Image — no URL stored</span>;
    }
    if (!signedMediaUrl) {
      return <span className="italic text-amber-600 dark:text-amber-400">Image — unavailable</span>;
    }
    const caption = m.text?.trim();
    return (
      <div className="space-y-2 py-1">
        <a
          href={signedMediaUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block rounded-lg border border-gray-200 dark:border-gray-600 overflow-hidden bg-gray-100 dark:bg-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
        >
          <img
            src={signedMediaUrl}
            alt={caption || 'Chat image'}
            className="max-h-48 max-w-[min(18rem,70vw)] w-auto object-contain"
            loading="lazy"
          />
        </a>
        {caption ? <p className="text-xs text-gray-500 dark:text-gray-400">{caption}</p> : null}
      </div>
    );
  }

  if (type === 'voice') {
    return (
      <div className="space-y-1 py-1">
        {m.media_url && signedMediaUrl ? (
          <audio controls src={signedMediaUrl} className="h-9 w-full max-w-xs" preload="metadata" />
        ) : m.media_url ? (
          <span className="italic text-amber-600 dark:text-amber-400">Voice — unavailable</span>
        ) : (
          <span className="italic text-amber-600 dark:text-amber-400">Voice — no URL</span>
        )}
      </div>
    );
  }

  if (type === 'location') {
    return (
      <div className="space-y-1 text-sm py-1">
        {m.location_address ? (
          <p className="text-gray-700 dark:text-gray-300">{m.location_address}</p>
        ) : null}
        {m.location_lat != null && m.location_lng != null ? (
          <p className="font-mono text-xs text-gray-500 dark:text-gray-400">
            {Number(m.location_lat).toFixed(5)}, {Number(m.location_lng).toFixed(5)}
          </p>
        ) : null}
        {m.text?.trim() ? <p className="text-gray-600 dark:text-gray-400">{m.text}</p> : null}
        {!m.location_address && (m.location_lat == null || m.location_lng == null) ? (
          <span className="italic text-gray-400">No location data</span>
        ) : null}
      </div>
    );
  }

  return (
    <span className="line-clamp-6 whitespace-pre-wrap break-words text-gray-700 dark:text-gray-300">
      {m.text?.trim() ? m.text : '—'}
    </span>
  );
}

export default function AdminChatLogs() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { scope } = useScopedOrganization();

  // Role guard — wait for app role, not Supabase JWT role
  useEffect(() => {
    if (!user) return;
    if (!hasHydratedAppRole(user.role)) return;
    if (!canAccessAdminPanel(user.role)) {
      toast.error("Access denied.");
      navigate("/dashboard", { replace: true });
    }
  }, [user, navigate]);

  const [messages, setMessages] = useState([]);
  const [filter, setFilter] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  const loadGen = useRef(0);

  // ---------------------------------------------------------------------------
  // Fetch — useCallback with explicit deps so the effect stays stable
  // ---------------------------------------------------------------------------
  const fetchMessages = useCallback(async (currentPage = 0, currentFilter = filter, currentStart = startDate, currentEnd = endDate) => {
    const gen = ++loadGen.current;
    setLoading(true);
    try {
      const from = currentPage * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;

      let query = scope(
        supabase.from('chat_messages').select('*', { count: 'exact' })
      )
        .order('created_at', { ascending: false })
        .range(from, to);

      if (currentFilter.trim()) {
        query = query.ilike('sender_name', `%${currentFilter.trim()}%`);
      }
      if (currentStart) {
        query = query.gte('created_at', currentStart);
      }
      if (currentEnd) {
        // Add end of day so messages on endDate are included
        query = query.lte('created_at', `${currentEnd}T23:59:59`);
      }

      const { data, error, count } = await query;
      if (error) throw error;
      if (gen !== loadGen.current) return;

      setMessages(data || []);
      setTotalCount(count || 0);
      setHasMore((count || 0) > (currentPage + 1) * PAGE_SIZE);
    } catch (err) {
      if (gen !== loadGen.current) return;
      console.error("Error fetching chat logs:", err);
      toast.error("Failed to load chat logs.");
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }, [filter, startDate, endDate, scope]);

  useEffect(() => {
    fetchMessages(0);
  }, [fetchMessages]);

  // ---------------------------------------------------------------------------
  // Apply filters — reset to page 0
  // ---------------------------------------------------------------------------
  const handleApplyFilters = () => {
    setPage(0);
    fetchMessages(0, filter, startDate, endDate);
  };

  // ---------------------------------------------------------------------------
  // Clear filters — pass cleared values directly to avoid stale state
  // ---------------------------------------------------------------------------
  const handleClearFilters = () => {
    setFilter("");
    setStartDate("");
    setEndDate("");
    setPage(0);
    fetchMessages(0, "", "", "");
  };

  // ---------------------------------------------------------------------------
  // Pagination
  // ---------------------------------------------------------------------------
  const handlePrev = () => {
    const newPage = Math.max(0, page - 1);
    setPage(newPage);
    fetchMessages(newPage);
  };

  const handleNext = () => {
    const newPage = page + 1;
    setPage(newPage);
    fetchMessages(newPage);
  };

  // ---------------------------------------------------------------------------
  // Export — fetches ALL matching rows (no page limit) for the export
  // ---------------------------------------------------------------------------
  const exportToExcel = async () => {
    setExporting(true);
    try {
      // Fetch all rows matching current filters for export
      let query = scope(
        supabase.from('chat_messages').select('*')
      ).order('created_at', { ascending: false });

      if (filter.trim()) query = query.ilike('sender_name', `%${filter.trim()}%`);
      if (startDate) query = query.gte('created_at', startDate);
      if (endDate) query = query.lte('created_at', `${endDate}T23:59:59`);

      const { data, error } = await query;
      if (error) throw error;

      const ExcelJS = (await import('exceljs')).default;
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Chat Logs');
      worksheet.columns = [
        { header: 'Sender',   key: 'sender',   width: 20 },
        { header: 'Type',     key: 'type',     width: 12 },
        { header: 'Message',  key: 'message',  width: 50 },
        { header: 'Media / location', key: 'extra', width: 45 },
        { header: 'Time',     key: 'time',     width: 22 },
        { header: 'Expires',  key: 'expires',  width: 22 },
        { header: 'Critical', key: 'critical', width: 10 },
      ];

      // Style header row
      worksheet.getRow(1).font = { bold: true };
      worksheet.getRow(1).fill = {
        type: 'pattern', pattern: 'solid',
        fgColor: { argb: 'FFE8EAF6' },
      };

      (data || []).forEach((m) => {
        const t = m.type || 'text';
        let extra = '';
        if (t === 'image' || t === 'voice') extra = m.media_url || '';
        else if (t === 'location') {
          extra = [m.location_address, m.location_lat != null && m.location_lng != null ? `${m.location_lat},${m.location_lng}` : '']
            .filter(Boolean)
            .join(' | ');
        }
        worksheet.addRow({
          sender: m.sender_name || '—',
          type: messageTypeLabel(t),
          message: m.text || '',
          extra,
          time: formatWatchDateTime(m.created_at) || '—',
          expires: m.expires_at ? formatWatchDateTime(m.expires_at) || '—' : '—',
          critical: m.is_critical ? 'Yes' : 'No',
        });
      });

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });

      // Create, click, then immediately revoke to prevent memory leak
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `chat_logs_${watchDayStamp()}.xlsx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url); // revoke after click

      toast.success(`Exported ${(data || []).length} messages.`);
    } catch (err) {
      console.error("Export failed:", err);
      toast.error("Export failed: " + err.message);
    } finally {
      setExporting(false);
    }
  };

  const startRow = page * PAGE_SIZE + 1;
  const endRow = Math.min((page + 1) * PAGE_SIZE, totalCount);

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-900 dark:to-gray-800 py-8 px-4 sm:px-6 lg:px-8">
      <div className="max-w-7xl mx-auto">

        {/* Header */}
        <div className="flex flex-col gap-4 mb-6">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white text-center sm:text-left">
            Emergency Chat Logs
          </h1>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => navigate("/admin")}
              className="inline-flex items-center gap-2 px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-gray-200 rounded-xl hover:bg-gray-300 dark:hover:bg-gray-600 transition text-sm font-medium"
            >
              <FaArrowLeft className="w-3 h-3" />
              Back to Admin
            </button>
            <div className="flex items-center gap-2 shrink-0">
              <ThemeToggle variant="toolbar" />
              <button
                type="button"
                onClick={exportToExcel}
                disabled={exporting || messages.length === 0}
                className="inline-flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white rounded-xl transition text-sm font-medium shadow-sm"
              >
                <FaFileExcel className="w-4 h-4" />
                {exporting ? 'Exporting...' : 'Export to Excel'}
              </button>
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-soft border border-gray-100 dark:border-gray-700 p-6 mb-6">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
            <FaFilter className="w-4 h-4 text-teal-500" />
            Filter Messages
          </h2>
          <div className="flex flex-wrap gap-3">
            <input
              type="text"
              placeholder="Filter by sender name"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleApplyFilters()}
              className="flex-1 min-w-[200px] rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-gray-900 dark:text-white placeholder-gray-400 focus:ring-2 focus:ring-teal-500 focus:border-transparent transition"
            />
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-gray-900 dark:text-white focus:ring-2 focus:ring-teal-500 focus:border-transparent transition"
            />
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-gray-900 dark:text-white focus:ring-2 focus:ring-teal-500 focus:border-transparent transition"
            />
            <button
              onClick={handleApplyFilters}
              className="px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded-xl transition text-sm font-medium shadow-sm"
            >
              Apply
            </button>
            <button
              onClick={handleClearFilters}
              className="inline-flex items-center gap-1 px-4 py-2 bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 rounded-xl transition text-sm font-medium"
            >
              <FaTimes className="w-3 h-3" />
              Clear
            </button>
          </div>
        </div>

        {/* Table */}
        <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-soft border border-gray-100 dark:border-gray-700 overflow-hidden">
          {loading ? (
            <div className="flex justify-center py-16">
              <BrandedLoader message="Loading chat logs…" size="md" />
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                  <thead className="bg-gray-50 dark:bg-gray-900">
                    <tr>
                      {['Sender', 'Type', 'Message', 'Time', 'Expires', 'Critical'].map((h) => (
                        <th key={h} className="px-6 py-3 text-left text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                    {messages.map((m) => (
                      <tr key={m.id} className={`hover:bg-gray-50 dark:hover:bg-gray-700 transition ${m.is_critical ? 'bg-red-50/40 dark:bg-red-900/10' : ''}`}>
                        <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900 dark:text-gray-200">
                          {m.sender_name || '—'}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-xs text-gray-500 dark:text-gray-400">
                          {messageTypeLabel(m.type)}
                        </td>
                        <td className="px-6 py-4 text-sm text-gray-600 dark:text-gray-400 max-w-md min-w-[12rem] align-top">
                          <LogMessageCell m={m} />
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                          {formatWatchDateTime(m.created_at) || '—'}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                          {m.expires_at ? formatWatchDateTime(m.expires_at) || '—' : '—'}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-center">
                          {m.is_critical
                            ? <span className="px-2 py-0.5 bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 text-xs rounded-full font-medium">Critical</span>
                            : <span className="text-gray-300 dark:text-gray-600">—</span>
                          }
                        </td>
                      </tr>
                    ))}
                    {messages.length === 0 && (
                      <tr>
                        <td colSpan={6} className="text-center py-12 text-gray-500 dark:text-gray-400">
                          No messages found.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {totalCount > PAGE_SIZE && (
                <div className="flex items-center justify-between px-6 py-4 border-t border-gray-100 dark:border-gray-700">
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    Showing {startRow}–{endRow} of {totalCount} messages
                  </p>
                  <div className="flex gap-2">
                    <button
                      onClick={handlePrev}
                      disabled={page === 0}
                      className="px-3 py-1.5 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-30 text-gray-700 dark:text-gray-300 text-sm rounded-lg transition disabled:cursor-not-allowed"
                    >
                      Previous
                    </button>
                    <button
                      onClick={handleNext}
                      disabled={!hasMore}
                      className="px-3 py-1.5 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-30 text-gray-700 dark:text-gray-300 text-sm rounded-lg transition disabled:cursor-not-allowed"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}