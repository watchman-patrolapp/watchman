import VehicleIcon, { normalizeVehicleType } from '../../components/VehicleIcon';
import { isLightMobilityVehicleType, getVehicleTypePublicLabel } from '../../utils/vehicleTypeConstants';
import { PATROL_MAX_ELAPSED_MS } from './patrolTiming';

export function PatrolWarningModal({
  showWarning,
  autoCloseAt,
  startTime,
  warningTriggeredRef,
  onDismissWarning,
  onScheduleAutoClose,
  onEndPatrol,
}) {
  if (!showWarning) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-2xl max-w-sm w-full p-6">
        <h2 className="text-xl font-bold mb-4 dark:text-white">Patrol Time Warning</h2>
        <p className="text-gray-700 dark:text-gray-300 mb-4">You've been on patrol for 2 hours. Do you want to continue?</p>
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={() => {
              onDismissWarning();
              if (autoCloseAt == null && startTime) {
                onScheduleAutoClose(startTime.getTime() + PATROL_MAX_ELAPSED_MS);
              }
              warningTriggeredRef.current = true;
            }}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            Continue
          </button>
          <button onClick={onEndPatrol} className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700">
            End Patrol
          </button>
        </div>
      </div>
    </div>
  );
}

export function WidgetEndPatrolConfirmModal({ open, onConfirm, onCancel }) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="widget-end-patrol-title"
        className="bg-white dark:bg-gray-800 rounded-2xl max-w-sm w-full p-6 shadow-2xl"
      >
        <h2 id="widget-end-patrol-title" className="text-xl font-bold mb-2 text-gray-900 dark:text-white">
          End patrol?
        </h2>
        <p className="text-gray-700 dark:text-gray-300 mb-4">
          You opened End patrol from the widget. Ending now stops live tracking. Confirm only if you
          mean to end this patrol.
        </p>
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-100 rounded-lg hover:bg-gray-300 dark:hover:bg-gray-600 transition"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700"
          >
            End Patrol
          </button>
        </div>
      </div>
    </div>
  );
}

export function VehiclePickerModal({
  open,
  vehicles,
  onPick,
  onClose,
}) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-2xl max-w-md w-full p-6 shadow-2xl">
        <h2 className="text-xl font-bold mb-4 text-gray-900 dark:text-white">Select Vehicle</h2>
        <div className="space-y-2">
          {vehicles.map(v => {
            const reg = v.registration?.trim();
            const norm = normalizeVehicleType(v.vehicle_type, v.make_model);
            const label = isLightMobilityVehicleType(v.vehicle_type)
              ? getVehicleTypePublicLabel(v.vehicle_type)
              : reg
                ? `${v.make_model}  (${reg})`
                : v.make_model;

            const subtitle = isLightMobilityVehicleType(v.vehicle_type)
              ? null
              : `${getVehicleTypePublicLabel(norm)} · ${v.color || 'unknown color'}`;

            return (
              <button
                key={v.id}
                onClick={() => onPick(v.id)}
                className="w-full text-left p-3 border border-gray-100 dark:border-gray-600 rounded-xl hover:bg-slate-50 dark:hover:bg-gray-700 transition"
              >
                <div className="flex items-center gap-3">
                  <div style={{
                    width: 36, height: 36,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    borderRadius: '50%',
                    backgroundColor: '#f1f5f9',
                    flexShrink: 0,
                  }}>
                    <VehicleIcon type={v.vehicle_type || 'car'} color={v.color} size="md" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-gray-900 dark:text-white truncate">{label}</p>
                    {subtitle && (
                      <p className="text-xs text-gray-400 dark:text-gray-500 capitalize">{subtitle}</p>
                    )}
                  </div>
                  {v.is_primary && (
                    <span className="ml-auto text-xs px-2 py-0.5 bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300 rounded-full font-medium flex-shrink-0">
                      Primary
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
        <button
          onClick={onClose}
          className="mt-4 w-full py-2 text-sm text-gray-400 dark:text-gray-500 hover:text-gray-700 dark:hover:text-gray-200 transition rounded-xl hover:bg-gray-50 dark:hover:bg-gray-700"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
