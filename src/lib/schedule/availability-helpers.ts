export interface TeacherRegisteredLesson {
  subject_name: string;
  subject_short_name: string;
  class_name: string;
  course_name: string;
  academic_period: string;
  start_date: string | null;
  end_date: string | null;
  room_name: string | null;
}

export const TEACHER_AVAILABILITY_CYCLE = [
  "AVAILABLE",
  "UNDESIRED",
  "UNAVAILABLE",
  "LESSON",
] as const;

export function getNextTeacherAvailabilityStatus(current: string): string {
  const idx = TEACHER_AVAILABILITY_CYCLE.indexOf(
    current as (typeof TEACHER_AVAILABILITY_CYCLE)[number]
  );
  if (idx === -1) return "UNDESIRED";
  return TEACHER_AVAILABILITY_CYCLE[(idx + 1) % TEACHER_AVAILABILITY_CYCLE.length];
}

export function getAvailabilityStatusMeta(status: string): {
  cls: string;
  label: string;
} {
  switch (status) {
    case "UNAVAILABLE":
      return { cls: "unavailable", label: "Indisponível" };
    case "UNDESIRED":
      return { cls: "undesired", label: "Indesejado" };
    case "LESSON":
      return { cls: "lesson", label: "Aula" };
    default:
      return { cls: "available", label: "Disponível" };
  }
}

function formatIsoToBr(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

function formatIsoToBrShort(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}/${parts[0].slice(-2)}`;
}

export function formatCourseValidity(lesson: TeacherRegisteredLesson): string {
  if (lesson.start_date && lesson.end_date) {
    return `${formatIsoToBr(lesson.start_date)} a ${formatIsoToBr(lesson.end_date)}`;
  }
  if (lesson.start_date) {
    return `A partir de ${formatIsoToBr(lesson.start_date)}`;
  }
  if (lesson.end_date) {
    return `Até ${formatIsoToBr(lesson.end_date)}`;
  }
  if (lesson.academic_period) {
    return `Período: ${lesson.academic_period}`;
  }
  return "Vigência não definida";
}

export function formatCompactCourseValidity(lesson: TeacherRegisteredLesson): string {
  if (lesson.start_date && lesson.end_date) {
    return `${formatIsoToBrShort(lesson.start_date)} - ${formatIsoToBrShort(lesson.end_date)}`;
  }
  if (lesson.start_date) {
    return `Desde ${formatIsoToBrShort(lesson.start_date)}`;
  }
  if (lesson.end_date) {
    return `Até ${formatIsoToBrShort(lesson.end_date)}`;
  }
  if (lesson.academic_period) {
    return lesson.academic_period;
  }
  return "Sem vigência";
}
