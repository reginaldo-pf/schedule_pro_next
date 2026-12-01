import { prisma, formatDateISO } from "@/lib/prisma";
import { ACTIVE_RUN_STATUSES } from "./collision-engine";
import type { TeacherRegisteredLesson } from "./availability-helpers";

/**
 * Loads registered schedule entries for a teacher from the latest active schedule run
 * in the project, grouped by `${period_id}_${day_of_week}`, including the related
 * course (group) validity dates.
 */
export async function getTeacherRegisteredLessonsMap(
  projectId: bigint,
  teacherId: bigint
): Promise<Record<string, TeacherRegisteredLesson[]>> {
  const latestRun = await prisma.solver_schedulegenerationrun.findFirst({
    where: {
      project_id: projectId,
      status: { in: [...ACTIVE_RUN_STATUSES] },
    },
    orderBy: [{ finished_at: "desc" }, { started_at: "desc" }],
    select: { id: true },
  });

  if (!latestRun) {
    return {};
  }

  const entries = await prisma.solver_generatedscheduleentry.findMany({
    where: {
      run_id: latestRun.id,
      classes_schoolclass: {
        groups_group: { status: { not: "INACTIVE" } },
      },
      OR: [
        { teacher_id: teacherId },
        {
          lessons_lesson: {
            lessons_lesson_teachers: {
              some: { teacher_id: teacherId },
            },
          },
        },
      ],
    },
    include: {
      classes_schoolclass: {
        include: {
          groups_group: {
            select: {
              name: true,
              academic_period: true,
              start_date: true,
              end_date: true,
            },
          },
        },
      },
      lessons_lesson: {
        include: {
          subjects_subject: {
            select: {
              name: true,
              abbreviated_name: true,
            },
          },
        },
      },
      rooms_room: {
        select: {
          name: true,
        },
      },
    },
  });

  const map: Record<string, TeacherRegisteredLesson[]> = {};
  const seenPerSlot = new Map<string, Set<string>>();

  for (const entry of entries) {
    const key = `${Number(entry.period_id)}_${entry.day_of_week}`;
    const subjectName = entry.lessons_lesson?.subjects_subject?.name || "Aula";
    const subjectShortName =
      entry.lessons_lesson?.subjects_subject?.abbreviated_name || subjectName;
    const className = entry.classes_schoolclass?.name || "";
    const group = entry.classes_schoolclass?.groups_group;
    const courseName = group?.name || "";
    const academicPeriod = group?.academic_period || "";
    const startDate = group?.start_date ? formatDateISO(group.start_date) : null;
    const endDate = group?.end_date ? formatDateISO(group.end_date) : null;
    const roomName = entry.rooms_room?.name || null;

    const dedupKey = `${Number(entry.lesson_id)}_${Number(entry.school_class_id)}`;
    let slotSeen = seenPerSlot.get(key);
    if (!slotSeen) {
      slotSeen = new Set<string>();
      seenPerSlot.set(key, slotSeen);
    }
    if (slotSeen.has(dedupKey)) continue;
    slotSeen.add(dedupKey);

    if (!map[key]) {
      map[key] = [];
    }
    map[key].push({
      subject_name: subjectName,
      subject_short_name: subjectShortName,
      class_name: className,
      course_name: courseName,
      academic_period: academicPeriod,
      start_date: startDate,
      end_date: endDate,
      room_name: roomName,
    });
  }

  return map;
}
