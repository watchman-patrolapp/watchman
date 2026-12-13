import { useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  FaCheck,
  FaChevronDown,
  FaChevronRight,
  FaMapMarkerAlt,
  FaPhone,
  FaUserFriends,
  FaUserShield,
} from "react-icons/fa";
import { hasHomePin } from "../../utils/homePin";
import {
  countCompleteSteps,
  getResidentChecklistSteps,
  markContactsChecked,
  readContactsChecked,
  shouldShowResidentChecklist,
} from "../../utils/residentChecklist";

const STEP_ICONS = {
  joined: FaUserFriends,
  "home-pin": FaMapMarkerAlt,
  verified: FaUserShield,
  contacts: FaPhone,
};

/**
 * Compact "Get started" checklist for new resident accounts.
 * Replaces the stacked amber warnings on ResidentDashboard; auto-hides at 4/4.
 * No patrol-presence information is shown here (standing OPSEC rule).
 */
export default function ResidentChecklistCard({ user, verification, householdUser, staffPreview, watchHousehold }) {
  const navigate = useNavigate();
  const controlsId = useId();
  const [expanded, setExpanded] = useState(true);
  const [contactsChecked, setContactsChecked] = useState(() => readContactsChecked(user?.id));

  const steps = getResidentChecklistSteps({
    user,
    verification,
    contactsChecked,
    hasPin: hasHomePin(user),
  });
  const completeCount = countCompleteSteps(steps);

  if (
    !shouldShowResidentChecklist({ householdUser, staffPreview, watchHousehold, steps })
  ) {
    return null;
  }

  const handleStepTap = (step) => {
    if (step.id === "contacts") {
      markContactsChecked(user?.id);
      setContactsChecked(true);
      navigate(step.target);
      return;
    }
    if (step.id === "joined" && !step.complete) {
      const prompt = document.getElementById("find-watch-prompt");
      if (prompt) {
        prompt.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      navigate(step.target);
      return;
    }
    navigate(step.target);
  };

  return (
    <section
      aria-labelledby="resident-checklist-title"
      className="overflow-hidden rounded-2xl border border-teal-200 bg-white shadow-sm dark:border-teal-800/70 dark:bg-gray-800"
    >
      <div className="flex items-center gap-3 px-4 py-2 sm:px-5">
        <h2
          id="resident-checklist-title"
          className="min-w-0 flex-1 truncate text-base font-semibold text-gray-900 dark:text-white"
        >
          Get started
        </h2>
        <span className="shrink-0 rounded-full bg-teal-50 px-2.5 py-1 text-xs font-semibold text-teal-800 dark:bg-teal-950/60 dark:text-teal-200">
          {completeCount} of 4
        </span>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-controls={controlsId}
          aria-label={expanded ? "Collapse Get started checklist" : "Expand Get started checklist"}
          className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-teal-700 transition hover:bg-teal-50 focus-visible:outline-2 focus-visible:outline-teal-600 dark:text-teal-300 dark:hover:bg-teal-950/50"
        >
          <FaChevronDown
            className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`}
            aria-hidden
          />
        </button>
      </div>

      <div className="px-4 pb-3 sm:px-5">
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={4}
          aria-valuenow={completeCount}
          aria-label={`${completeCount} of 4 steps complete`}
          className="h-1.5 overflow-hidden rounded-full bg-teal-100 dark:bg-teal-950/70"
        >
          <div
            className="h-full rounded-full bg-teal-600 transition-[width] dark:bg-teal-400"
            style={{ width: `${(completeCount / 4) * 100}%` }}
          />
        </div>
      </div>

      {expanded ? (
        <ul id={controlsId} className="divide-y divide-gray-100 border-t border-gray-100 dark:divide-gray-700 dark:border-gray-700">
          {steps.map((step) => {
            const Icon = STEP_ICONS[step.id] || FaCheck;
            return (
              <li key={step.id}>
                <button
                  type="button"
                  onClick={() => handleStepTap(step)}
                  className="flex min-h-[48px] w-full items-center gap-3 px-4 py-2.5 text-left transition hover:bg-teal-50/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-600 dark:hover:bg-teal-950/40 sm:px-5"
                >
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                      step.complete
                        ? "bg-teal-600 text-white dark:bg-teal-500 dark:text-teal-950"
                        : "border border-teal-300 bg-teal-50 text-teal-700 dark:border-teal-700 dark:bg-teal-950/60 dark:text-teal-300"
                    }`}
                    aria-hidden
                  >
                    {step.complete ? <FaCheck className="h-3.5 w-3.5" /> : <Icon className="h-3.5 w-3.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block text-sm font-semibold ${
                        step.complete
                          ? "text-gray-500 line-through decoration-teal-600/60 dark:text-gray-400"
                          : "text-gray-900 dark:text-white"
                      }`}
                    >
                      {step.title}
                    </span>
                    <span className="block text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                      {step.subtitle}
                    </span>
                  </span>
                  {step.complete ? (
                    <span className="sr-only">Complete</span>
                  ) : (
                    <FaChevronRight
                      className="h-3.5 w-3.5 shrink-0 text-gray-400 dark:text-gray-500"
                      aria-hidden
                    />
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
