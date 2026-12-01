import { prisma } from "../prisma";
import {
  ACTIVE_RUN_STATUSES,
  DAY_LABELS,
  DAY_SHORT_LABELS,
  DAY_WEIGHTS,
} from "./collision-engine";
import { PlanService } from "../services/access-control";
import {
  doDateRangesOverlap,
  doGroupListsOverlap,
  getCombinedDateRange,
  maxSimultaneousInRange,
  toIsoDateStr,
  type DateRange,
} from "./group-helpers";

export interface AuditError {
  code: string;
  lesson_id?: number;
  teacher_id?: number;
  class_id?: number;
  unit?: string;
  title?: string;
  message: string;
}

export interface AuditResult {
  ok: boolean;
  errors: AuditError[];
  warnings: AuditError[];
  summary: {
    days: number;
    periods: number;
    lessons: number;
    teachers: number;
    classes: number;
    rooms: number;
  };
}

export interface SolverSlot {
  key: string;
  day: string;
  period_id: number;
  shift: string;
  position: number;
}

export interface SolverLessonUnit {
  key: string;
  lesson_id: number;
  lesson_index: number;
  total_units_for_lesson: number;
  subject_name: string;
  class_ids: number[];
  teacher_ids: number[];
  room_id: number | null;
  max_lessons_per_day: number;
  max_days_of_lessons: number;
  grouping_type: string;
  allow_consecutive_days: boolean;
  class_groups: number[];
  class_levels: string[];
  date_range: DateRange;
  fixed_slot_key: string | null;
  is_locked: boolean;
}

export interface GeneratedEntryOutput {
  lesson_id: number;
  lesson_index: number;
  school_class_id: number;
  teacher_id: number | null;
  teacher_ids: number[];
  room_id: number | null;
  period_id: number;
  day_of_week: string;
  is_locked: boolean;
}

export class ScheduleAuditService {
  static getProjectDays(project: {
    monday: boolean;
    tuesday: boolean;
    wednesday: boolean;
    thursday: boolean;
    friday: boolean;
    saturday: boolean;
    sunday: boolean;
  }): string[] {
    const days: [string, boolean][] = [
      ["MONDAY", project.monday],
      ["TUESDAY", project.tuesday],
      ["WEDNESDAY", project.wednesday],
      ["THURSDAY", project.thursday],
      ["FRIDAY", project.friday],
      ["SATURDAY", project.saturday],
      ["SUNDAY", project.sunday],
    ];
    return days.filter(([, enabled]) => enabled).map(([day]) => day);
  }

  static async getClassPeriods(projectId: bigint) {
    return await prisma.periods_period.findMany({
      where: {
        project_id: projectId,
        period_type: "CLASS",
      },
      orderBy: [{ start_time: "asc" }, { order: "asc" }],
    });
  }

  static async audit(projectId: bigint): Promise<AuditResult> {
    const project = await prisma.schedules_project.findUnique({
      where: { id: projectId },
    });
    if (!project) {
      return {
        ok: false,
        errors: [{ code: "PROJECT_NOT_FOUND", message: "Projeto não encontrado." }],
        warnings: [],
        summary: { days: 0, periods: 0, lessons: 0, teachers: 0, classes: 0, rooms: 0 },
      };
    }

    const days = this.getProjectDays(project);
    const periods = await this.getClassPeriods(projectId);
    const lessons = await prisma.lessons_lesson.findMany({
      where: {
        project_id: projectId,
        active: true,
        subjects_subject: { groups_group: { status: { not: "INACTIVE" } } },
      },
      include: {
        subjects_subject: true,
        rooms_room: true,
        lessons_lesson_classes: {
          include: { classes_schoolclass: true },
        },
        lessons_lesson_teachers: {
          include: { teachers_teacher: true },
        },
      },
    });

    const [teachersCount, classesCount, roomsCount] = await Promise.all([
      prisma.teachers_teacher.count({ where: { project_id: projectId } }),
      prisma.classes_schoolclass.count({ where: { project_id: projectId } }),
      prisma.rooms_room.count({ where: { project_id: projectId } }),
    ]);

    const errors: AuditError[] = [];
    const warnings: AuditError[] = [];

    if (days.length === 0) {
      errors.push({
        code: "NO_ACTIVE_DAYS",
        message: "Nenhum dia letivo ativo no projeto.",
      });
    }

    if (periods.length === 0) {
      errors.push({
        code: "NO_CLASS_PERIODS",
        message: "Nenhum período do tipo aula cadastrado.",
      });
    }

    if (lessons.length === 0) {
      errors.push({
        code: "NO_LESSONS",
        message: "Nenhuma aula ativa cadastrada.",
      });
    }

    for (const lesson of lessons) {
      const classes = lesson.lessons_lesson_classes.filter(
        (lc) => lc.classes_schoolclass.active
      );
      const teachers = lesson.lessons_lesson_teachers;
      const classFallbackRoomId =
        classes.find((lc) => lc.classes_schoolclass.room_id != null)
          ?.classes_schoolclass.room_id ?? null;
      const roomId =
        lesson.room_id ??
        lesson.subjects_subject?.room_id ??
        classFallbackRoomId;

      if (classes.length === 0) {
        errors.push({
          code: "LESSON_WITHOUT_CLASS",
          lesson_id: Number(lesson.id),
          message: `A aula ${lesson.id} (${lesson.subjects_subject?.name || ""}) não possui turma.`,
        });
      }

      if (teachers.length === 0) {
        errors.push({
          code: "LESSON_WITHOUT_TEACHER",
          lesson_id: Number(lesson.id),
          message: `A aula ${lesson.id} (${lesson.subjects_subject?.name || ""}) não possui professor.`,
        });
      }

      if (!roomId) {
        warnings.push({
          code: "LESSON_WITHOUT_ROOM",
          lesson_id: Number(lesson.id),
          message: `A aula ${lesson.id} (${lesson.subjects_subject?.name || ""}) não possui sala definida.`,
        });
      }

      if (lesson.number_of_lessons < 1) {
        errors.push({
          code: "LESSON_WITHOUT_QUANTITY",
          lesson_id: Number(lesson.id),
          message: `A aula ${lesson.id} precisa de ao menos um tempo.`,
        });
      }
    }

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      summary: {
        days: days.length,
        periods: periods.length,
        lessons: lessons.length,
        teachers: teachersCount,
        classes: classesCount,
        rooms: roomsCount,
      },
    };
  }
}

export class ScheduleValidationService {
  /**
   * Validates manual schedule entries for availability and cross-class collisions
   * Fixes all 4 collision gaps from the original implementation.
   */
  static async validateEntries(
    projectId: bigint,
    entries: GeneratedEntryOutput[],
    editedClassId?: number | null
  ) {
    if (!entries || entries.length === 0) return;

    const [
      teacherUnavailRows,
      roomUnavailRows,
      classUnavailRows,
      teachersList,
      roomsList,
      classesList,
      groupsList,
      periodsList,
      latestRun,
    ] = await Promise.all([
      prisma.availability_teacheravailability.findMany({
        where: {
          teachers_teacher: { project_id: projectId },
          status: { in: ["UNAVAILABLE", "LESSON"] },
        },
      }),
      prisma.availability_roomavailability.findMany({
        where: {
          rooms_room: { project_id: projectId },
          status: "UNAVAILABLE",
        },
      }),
      prisma.availability_schoolclassavailability.findMany({
        where: {
          classes_schoolclass: { project_id: projectId },
          status: "UNAVAILABLE",
        },
      }),
      prisma.teachers_teacher.findMany({ where: { project_id: projectId } }),
      prisma.rooms_room.findMany({ where: { project_id: projectId } }),
      prisma.classes_schoolclass.findMany({ where: { project_id: projectId } }),
      prisma.groups_group.findMany({ where: { project_id: projectId } }),
      prisma.periods_period.findMany({ where: { project_id: projectId } }),
      prisma.solver_schedulegenerationrun.findFirst({
        where: {
          project_id: projectId,
          status: { in: [...ACTIVE_RUN_STATUSES] },
        },
        orderBy: [{ finished_at: "desc" }, { started_at: "desc" }],
        include: {
          solver_generatedscheduleentry: {
            where: {
              classes_schoolclass: {
                groups_group: { status: { not: "INACTIVE" } },
              },
            },
            include: {
              lessons_lesson: {
                include: {
                  lessons_lesson_teachers: true,
                  subjects_subject: true,
                },
              },
            },
          },
        },
      }),
    ]);

    const groupRanges = new Map<number, DateRange>(
      groupsList.map((g) => [
        Number(g.id),
        {
          start_date: toIsoDateStr(g.start_date),
          end_date: toIsoDateStr(g.end_date),
        },
      ])
    );
    const classGroupMap = new Map<number, number>(
      classesList.map((c) => [Number(c.id), Number(c.group_id)])
    );

    const teacherUnavail = new Map<string, DateRange[]>();
    for (const r of teacherUnavailRows) {
      const k = `${Number(r.teacher_id)}_${Number(r.period_id)}_${r.day_of_week}`;
      const list = teacherUnavail.get(k) || [];
      list.push({
        start_date: toIsoDateStr(r.valid_from),
        end_date: toIsoDateStr(r.valid_until),
      });
      teacherUnavail.set(k, list);
    }

    const roomUnavail = new Set(
      roomUnavailRows.map(
        (r) => `${Number(r.room_id)}_${Number(r.period_id)}_${r.day_of_week}`
      )
    );
    const classUnavail = new Set(
      classUnavailRows.map(
        (r) => `${Number(r.school_class_id)}_${Number(r.period_id)}_${r.day_of_week}`
      )
    );

    const teachers = new Map(teachersList.map((t) => [Number(t.id), t]));
    const rooms = new Map(roomsList.map((r) => [Number(r.id), r]));
    const schoolClasses = new Map(classesList.map((c) => [Number(c.id), c]));
    const periods = new Map(periodsList.map((p) => [Number(p.id), p]));

    const teacherBusy = new Map<string, { lessonId: number; groupIds: number[] }[]>();
    const roomBusy = new Map<string, { lessonId: number; groupIds: number[] }[]>();
    const classBusy = new Map<string, number>(); // key -> lesson_id

    const classesInEntries = new Set<number>(
      entries.map((e) => e.school_class_id)
    );
    if (editedClassId) {
      classesInEntries.add(Number(editedClassId));
    }
    const lessonsBeingSaved = new Set<number>(entries.map((e) => e.lesson_id));

    if (latestRun) {
      for (const existing of latestRun.solver_generatedscheduleentry) {
        const scId = Number(existing.school_class_id);
        const lId = Number(existing.lesson_id);
        if (classesInEntries.has(scId) || lessonsBeingSaved.has(lId)) {
          continue;
        }
        const pId = Number(existing.period_id);
        const day = existing.day_of_week;
        const gId = classGroupMap.get(scId);
        const entryGroupIds = gId ? [gId] : [];

        for (const lt of existing.lessons_lesson.lessons_lesson_teachers) {
          const tId = Number(lt.teacher_id);
          const tKey = `${tId}_${pId}_${day}`;
          const list = teacherBusy.get(tKey) || [];
          list.push({ lessonId: lId, groupIds: entryGroupIds });
          teacherBusy.set(tKey, list);
        }

        const effectiveRoomId = existing.room_id
          ? Number(existing.room_id)
          : existing.lessons_lesson.subjects_subject?.room_id
          ? Number(existing.lessons_lesson.subjects_subject.room_id)
          : null;

        if (effectiveRoomId) {
          const rKey = `${effectiveRoomId}_${pId}_${day}`;
          const list = roomBusy.get(rKey) || [];
          list.push({ lessonId: lId, groupIds: entryGroupIds });
          roomBusy.set(rKey, list);
        }

        classBusy.set(`${scId}_${pId}_${day}`, lId);
      }
    }

    for (const entry of entries) {
      const dayDisplay = DAY_SHORT_LABELS[entry.day_of_week] || entry.day_of_week;
      const period = periods.get(entry.period_id);
      const periodDisplay = period ? period.name : `período ${entry.period_id}`;
      const lessonId = entry.lesson_id;
      const gId = entry.school_class_id ? classGroupMap.get(entry.school_class_id) : undefined;
      const entryGroupIds = gId ? [gId] : [];
      const entryRange = getCombinedDateRange(entryGroupIds, groupRanges);

      // Validate all teachers of this lesson (co-teaching aware)
      const teacherIds =
        entry.teacher_ids && entry.teacher_ids.length > 0
          ? entry.teacher_ids
          : entry.teacher_id
          ? [entry.teacher_id]
          : [];

      for (const tId of teacherIds) {
        const tKey = `${tId}_${entry.period_id}_${entry.day_of_week}`;
        const unavRanges = teacherUnavail.get(tKey) || [];
        if (unavRanges.some((r) => doDateRangesOverlap(entryRange, r))) {
          const t = teachers.get(tId);
          throw new Error(
            `O professor ${t?.name || "Desconhecido"} está indisponível na ${dayDisplay} (${periodDisplay}).`
          );
        }
        const busyList = teacherBusy.get(tKey) || [];
        const hasConflict = busyList.some(
          (b) =>
            b.lessonId !== lessonId &&
            doGroupListsOverlap(entryGroupIds, b.groupIds, groupRanges)
        );
        if (hasConflict) {
          const t = teachers.get(tId);
          throw new Error(
            `O professor ${t?.name || "Desconhecido"} já possui outra aula na ${dayDisplay} (${periodDisplay}).`
          );
        }
        busyList.push({ lessonId, groupIds: entryGroupIds });
        teacherBusy.set(tKey, busyList);
      }

      // Validate room availability & simultaneous_lessons capacity
      if (entry.room_id) {
        const rKey = `${entry.room_id}_${entry.period_id}_${entry.day_of_week}`;
        if (roomUnavail.has(rKey)) {
          const r = rooms.get(entry.room_id);
          throw new Error(
            `A sala ${r?.name || "Desconhecida"} está indisponível na ${dayDisplay} (${periodDisplay}).`
          );
        }
        const room = rooms.get(entry.room_id);
        const simultLimit = room ? room.simultaneous_lessons : 1;
        const allocatedList = roomBusy.get(rKey) || [];
        const overlappingDistinctLessons = new Set(
          allocatedList
            .filter(
              (b) =>
                b.lessonId !== lessonId &&
                doGroupListsOverlap(entryGroupIds, b.groupIds, groupRanges)
            )
            .map((b) => b.lessonId)
        );
        if (overlappingDistinctLessons.size >= simultLimit) {
          throw new Error(
            `A sala ${room?.name || "Desconhecida"} excedeu a capacidade de aulas simultâneas (${simultLimit}) na ${dayDisplay} (${periodDisplay}).`
          );
        }
        allocatedList.push({ lessonId, groupIds: entryGroupIds });
        roomBusy.set(rKey, allocatedList);
      }

      // Validate class shift, availability & collision
      if (entry.school_class_id) {
        const sc = schoolClasses.get(entry.school_class_id);
        if (
          sc &&
          sc.shifts &&
          sc.shifts.length > 0 &&
          period &&
          !sc.shifts.includes(period.shift)
        ) {
          throw new Error(
            `A turma ${sc.name} não possui aulas configuradas no turno do horário ${periodDisplay}.`
          );
        }
        const cKey = `${entry.school_class_id}_${entry.period_id}_${entry.day_of_week}`;
        if (classUnavail.has(cKey)) {
          throw new Error(
            `A turma ${sc?.name || "Desconhecida"} está indisponível na ${dayDisplay} (${periodDisplay}).`
          );
        }
        const busyLessonId = classBusy.get(cKey);
        if (busyLessonId !== undefined && busyLessonId !== lessonId) {
          const sc = schoolClasses.get(entry.school_class_id);
          throw new Error(
            `A turma ${sc?.name || "Desconhecida"} já possui outra aula na ${dayDisplay} (${periodDisplay}).`
          );
        }
        classBusy.set(cKey, lessonId);
      }
    }
  }
}

export class ScheduleSolver {
  static async solve(projectId: bigint, targetClassIds?: number[] | null) {
    const audit = await ScheduleAuditService.audit(projectId);
    if (!audit.ok) {
      return {
        status: "INVALID",
        diagnostics: audit,
        entries: [] as GeneratedEntryOutput[],
        unallocated: [] as { lesson_id: number; lesson_index: number; unit_key: string }[],
        objective_value: null as number | null,
      };
    }

    const project = (await prisma.schedules_project.findUnique({
      where: { id: projectId },
    }))!;

    const days = ScheduleAuditService.getProjectDays(project);
    const periods = await ScheduleAuditService.getClassPeriods(projectId);

    const shiftIndexMap = new Map<string, number>();
    const shiftPeriodCounter = new Map<string, number>();
    const periodPosMap = new Map<number, number>();
    for (const p of periods) {
      if (!shiftIndexMap.has(p.shift)) {
        shiftIndexMap.set(p.shift, shiftIndexMap.size);
      }
      const sIdx = shiftIndexMap.get(p.shift)!;
      const inShiftIdx = shiftPeriodCounter.get(p.shift) || 0;
      shiftPeriodCounter.set(p.shift, inShiftIdx + 1);
      // Leave a 100-slot gap between shifts so cross-shift periods are never treated as adjacent
      periodPosMap.set(Number(p.id), sIdx * 100 + inShiftIdx);
    }

    const periodNameMap = new Map(periods.map((p) => [Number(p.id), p.name]));
    const slots: SolverSlot[] = [];
    for (const day of days) {
      for (const p of periods) {
        const pId = Number(p.id);
        slots.push({
          key: `${day}_${pId}`,
          day,
          period_id: pId,
          shift: p.shift,
          position: periodPosMap.get(pId) ?? 0,
        });
      }
    }
    const slotByKey = new Map(slots.map((s) => [s.key, s]));

    // Fetch latest run including PARTIAL!
    const latestRun = await prisma.solver_schedulegenerationrun.findFirst({
      where: {
        project_id: projectId,
        status: { in: [...ACTIVE_RUN_STATUSES] },
      },
      orderBy: [{ finished_at: "desc" }, { started_at: "desc" }],
      include: {
        solver_generatedscheduleentry: true,
      },
    });

    const fixedEntries = new Map<string, { slot_key: string; is_locked: boolean }>();
    if (latestRun) {
      for (const entry of latestRun.solver_generatedscheduleentry) {
        const key = `lesson_${Number(entry.lesson_id)}_unit_${entry.lesson_index}`;
        fixedEntries.set(key, {
          slot_key: `${entry.day_of_week}_${Number(entry.period_id)}`,
          is_locked: entry.is_locked,
        });
      }
    }

    const [lessons, groupsList] = await Promise.all([
      prisma.lessons_lesson.findMany({
        where: {
          project_id: projectId,
          active: true,
          subjects_subject: { groups_group: { status: { not: "INACTIVE" } } },
        },
        include: {
          subjects_subject: true,
          lessons_lesson_classes: {
            include: { classes_schoolclass: true },
          },
          lessons_lesson_teachers: true,
        },
        orderBy: { id: "asc" },
      }),
      prisma.groups_group.findMany({ where: { project_id: projectId } }),
    ]);

    const groupRanges = new Map<number, DateRange>(
      groupsList.map((g) => [
        Number(g.id),
        {
          start_date: toIsoDateStr(g.start_date),
          end_date: toIsoDateStr(g.end_date),
        },
      ])
    );

    const targetSet =
      targetClassIds && targetClassIds.length > 0
        ? new Set(targetClassIds.map((id) => Number(id)))
        : null;

    const units: SolverLessonUnit[] = [];
    for (const lesson of lessons) {
      const classObjs = lesson.lessons_lesson_classes
        .map((lc) => lc.classes_schoolclass)
        .filter((c) => c.active);
      if (classObjs.length === 0) continue;

      const classIds = classObjs.map((c) => Number(c.id));
      const isTarget = !targetSet || classIds.some((cId) => targetSet.has(cId));

      const teacherIds = lesson.lessons_lesson_teachers.map((lt) => Number(lt.teacher_id));
      const classFallbackRoomId =
        classObjs.find((c) => c.room_id != null)?.room_id ?? null;
      const roomId = lesson.room_id
        ? Number(lesson.room_id)
        : lesson.subjects_subject?.room_id
        ? Number(lesson.subjects_subject.room_id)
        : classFallbackRoomId
        ? Number(classFallbackRoomId)
        : null;

      const classGroups = Array.from(
        new Set(classObjs.map((c) => Number(c.group_id)).filter(Boolean))
      );
      const classLevels = Array.from(
        new Set(classObjs.map((c) => c.level).filter(Boolean))
      );
      const unitDateRange = getCombinedDateRange(classGroups, groupRanges);

      for (let i = 1; i <= lesson.number_of_lessons; i++) {
        const unitKey = `lesson_${Number(lesson.id)}_unit_${i}`;
        const fixedInfo = fixedEntries.get(unitKey);
        const fixedSlot = fixedInfo ? fixedInfo.slot_key : null;
        const isLocked = fixedInfo ? fixedInfo.is_locked : false;

        if (!isTarget && !fixedSlot) {
          continue;
        }

        units.push({
          key: unitKey,
          lesson_id: Number(lesson.id),
          lesson_index: i,
          total_units_for_lesson: lesson.number_of_lessons,
          subject_name: lesson.subjects_subject?.name || "Aula",
          class_ids: classIds,
          teacher_ids: teacherIds,
          room_id: roomId,
          max_lessons_per_day: lesson.max_lessons_per_day,
          max_days_of_lessons: lesson.max_days_of_lessons,
          grouping_type: lesson.grouping_type,
          allow_consecutive_days: lesson.allow_consecutive_days,
          class_groups: classGroups,
          class_levels: classLevels,
          date_range: unitDateRange,
          fixed_slot_key: !isTarget || isLocked ? fixedSlot : null,
          is_locked: isLocked,
        });
      }
    }

    // Build availability maps
    const [teacherAvs, roomAvs, classAvs, schoolClasses, activeTeachers, rooms] =
      await Promise.all([
        prisma.availability_teacheravailability.findMany({
          where: { teachers_teacher: { project_id: projectId } },
        }),
        prisma.availability_roomavailability.findMany({
          where: { rooms_room: { project_id: projectId }, status: "UNAVAILABLE" },
        }),
        prisma.availability_schoolclassavailability.findMany({
          where: { classes_schoolclass: { project_id: projectId }, status: "UNAVAILABLE" },
        }),
        prisma.classes_schoolclass.findMany({ where: { project_id: projectId, active: true } }),
        prisma.teachers_teacher.findMany({ where: { project_id: projectId, active: true } }),
        prisma.rooms_room.findMany({ where: { project_id: projectId, active: true } }),
      ]);

    const teacherUnavailable = new Map<string, DateRange[]>();
    const teacherUndesired = new Map<string, DateRange[]>();
    for (const av of teacherAvs) {
      const k = `${Number(av.teacher_id)}_${Number(av.period_id)}_${av.day_of_week}`;
      const range: DateRange = {
        start_date: toIsoDateStr(av.valid_from),
        end_date: toIsoDateStr(av.valid_until),
      };
      if (av.status === "UNAVAILABLE" || av.status === "LESSON") {
        const list = teacherUnavailable.get(k) || [];
        list.push(range);
        teacherUnavailable.set(k, list);
      }
      if (av.status === "UNDESIRED") {
        const list = teacherUndesired.get(k) || [];
        list.push(range);
        teacherUndesired.set(k, list);
      }
    }

    const roomUnavailable = new Set<string>(
      roomAvs.map((av) => `${Number(av.room_id)}_${Number(av.period_id)}_${av.day_of_week}`)
    );
    const classUnavailable = new Set<string>(
      classAvs.map(
        (av) => `${Number(av.school_class_id)}_${Number(av.period_id)}_${av.day_of_week}`
      )
    );
    const classShifts = new Map<number, string[]>(
      schoolClasses.map((c) => [Number(c.id), c.shifts || []])
    );
    const teacherMap = new Map(activeTeachers.map((t) => [Number(t.id), t]));
    const roomCapacity = new Map(rooms.map((r) => [Number(r.id), r.simultaneous_lessons]));

    const isSlotForbidden = (unit: SolverLessonUnit, slot: SolverSlot): boolean => {
      for (const tId of unit.teacher_ids) {
        const unavRanges = teacherUnavailable.get(`${tId}_${slot.period_id}_${slot.day}`);
        if (unavRanges && unavRanges.some((r) => doDateRangesOverlap(unit.date_range, r))) {
          return true;
        }
      }
      for (const cId of unit.class_ids) {
        if (classUnavailable.has(`${cId}_${slot.period_id}_${slot.day}`)) {
          return true;
        }
        const allowedShifts = classShifts.get(cId) || [];
        if (allowedShifts.length > 0 && !allowedShifts.includes(slot.shift)) {
          return true;
        }
      }
      if (unit.room_id) {
        if (!roomCapacity.has(unit.room_id)) {
          return true;
        }
        if (roomUnavailable.has(`${unit.room_id}_${slot.period_id}_${slot.day}`)) {
          return true;
        }
      }
      return false;
    };

    const getSlotPenalty = (unit: SolverLessonUnit, slot: SolverSlot): number => {
      let pen = 0;
      for (const tId of unit.teacher_ids) {
        const undRanges = teacherUndesired.get(`${tId}_${slot.period_id}_${slot.day}`);
        if (undRanges && undRanges.some((r) => doDateRangesOverlap(unit.date_range, r))) {
          pen += 1;
        }
      }
      return pen;
    };

    const unallocatedErrors: AuditError[] = [];
    const validSlotsByUnit = new Map<string, SolverSlot[]>();

    for (const unit of units) {
      if (unit.fixed_slot_key) {
        const fixedSlot = slotByKey.get(unit.fixed_slot_key);
        if (fixedSlot && !isSlotForbidden(unit, fixedSlot)) {
          validSlotsByUnit.set(unit.key, [fixedSlot]);
        } else {
          const [fixedDay, fixedPeriodIdStr] = unit.fixed_slot_key.split("_");
          const fixedDayLabel =
            DAY_LABELS[fixedDay] || DAY_SHORT_LABELS[fixedDay] || fixedDay;
          const fixedPeriodName =
            periodNameMap.get(Number(fixedPeriodIdStr)) || fixedPeriodIdStr;
          const fixedSlotLabel = fixedPeriodName
            ? `${fixedDayLabel} - ${fixedPeriodName}`
            : fixedDayLabel;
          unallocatedErrors.push({
            code: "FIXED_SLOT_UNAVAILABLE",
            unit: unit.key,
            lesson_id: unit.lesson_id,
            title: `Horário fixo indisponível: ${unit.subject_name}`,
            message: `O horário fixo da aula de ${unit.subject_name} (${fixedSlotLabel}) ficou indisponível.`,
          });
          validSlotsByUnit.set(unit.key, []);
        }
        continue;
      }

      const valid = slots.filter((s) => !isSlotForbidden(unit, s));
      validSlotsByUnit.set(unit.key, valid);
      if (valid.length === 0) {
        unallocatedErrors.push({
          code: "UNIT_WITHOUT_VALID_SLOT",
          unit: unit.key,
          lesson_id: unit.lesson_id,
          title: `Sem horários válidos: ${unit.subject_name}`,
          message: `Uma unidade de aula de ${unit.subject_name} não possui nenhum horário compatível disponível.`,
        });
      }
    }

    // Run solver search with hard constraints & soft penalty minimization
    const assignment = this.runConstraintSearch({
      units,
      slots,
      validSlotsByUnit,
      getSlotPenalty,
      teacherMap,
      roomCapacity,
      groupRanges,
    });

    const entries: GeneratedEntryOutput[] = [];
    for (const unit of units) {
      const assignedSlotKey = assignment.get(unit.key);
      if (!assignedSlotKey) continue;
      const slot = slotByKey.get(assignedSlotKey)!;
      const primaryTeacherId = unit.teacher_ids.length > 0 ? unit.teacher_ids[0] : null;

      for (const classId of unit.class_ids) {
        entries.push({
          lesson_id: unit.lesson_id,
          lesson_index: unit.lesson_index,
          school_class_id: classId,
          teacher_id: primaryTeacherId,
          teacher_ids: unit.teacher_ids,
          room_id: unit.room_id,
          period_id: slot.period_id,
          day_of_week: slot.day,
          is_locked: unit.is_locked,
        });
      }
    }

    const unallocatedUnits = units.filter((u) => !assignment.has(u.key));
    const unallocated = unallocatedUnits.map((u) => ({
      lesson_id: u.lesson_id,
      lesson_index: u.lesson_index,
      unit_key: u.key,
    }));

    const isSat = assignment.size === units.length && unallocatedErrors.length === 0;
    const status = isSat
      ? "SATISFIABLE"
      : assignment.size > 0
      ? "PARTIAL"
      : "UNSATISFIABLE";

    const diagnostics: Record<string, unknown> = {
      audit,
      z3_status: isSat ? "sat" : assignment.size > 0 ? "partial" : "unsat",
      assigned_units: assignment.size,
      total_units: units.length,
    };

    if (!isSat) {
      const constraintErrors = this.diagnoseUnsatConstraints({
        units,
        slots,
        isSlotForbidden,
        teacherUnavailable,
        classUnavailable,
        roomUnavailable,
        classShifts,
        teacherMap,
        schoolClasses,
        rooms,
      });
      // Deduplicate errors by code + lesson_id/teacher_id/class_id
      const combined = [...unallocatedErrors, ...constraintErrors];
      const uniqueErrors: AuditError[] = [];
      const seenKeys = new Set<string>();
      for (const err of combined) {
        const k = `${err.code}_${err.lesson_id || ""}_${err.teacher_id || ""}_${err.class_id || ""}`;
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          uniqueErrors.push(err);
        }
      }
      diagnostics.errors = uniqueErrors;
    }

    return {
      status,
      diagnostics,
      entries,
      unallocated,
      objective_value: 0,
    };
  }

  private static runConstraintSearch({
    units,
    slots,
    validSlotsByUnit,
    getSlotPenalty,
    teacherMap,
    roomCapacity,
    groupRanges,
  }: {
    units: SolverLessonUnit[];
    slots: SolverSlot[];
    validSlotsByUnit: Map<string, SolverSlot[]>;
    getSlotPenalty: (u: SolverLessonUnit, s: SolverSlot) => number;
    teacherMap: Map<
      number,
      {
        id: bigint;
        max_lessons_day: number;
        min_lessons_day: number;
        max_lessons_level: number;
        max_lessons_group: number;
        reduce_days: boolean;
        reduce_windows: boolean;
        displacement: string;
      }
    >;
    roomCapacity: Map<number, number>;
    groupRanges: Map<number, DateRange>;
  }): Map<string, string> {
    // Group units by lesson so DUPLAS / SEQUENCIA pairs can be scheduled together cleanly
    const assignment = new Map<string, string>();

    const teacherSlotUsed = new Map<string, SolverLessonUnit[]>(); // `${teacher_id}_${slot.key}`
    const classSlotUsed = new Set<string>(); // `${class_id}_${slot.key}`
    const roomSlotLessons = new Map<string, Map<number, SolverLessonUnit>>(); // `${room_id}_${slot.key}` -> Map<lesson_id, unit>

    const lessonDayCount = new Map<string, number>(); // `${lesson_id}_${day}` -> count
    const lessonDayPositions = new Map<string, number[]>(); // `${lesson_id}_${day}` -> slot.position[]
    const lessonDaysUsed = new Map<number, Set<string>>(); // lesson_id -> Set<day>

    const teacherDayUnits = new Map<
      string,
      { unit: SolverLessonUnit; position: number; shift: string }[]
    >(); // `${teacher_id}_${day}`

    const canAssign = (
      unit: SolverLessonUnit,
      slot: SolverSlot,
      strictGrouping: boolean
    ): boolean => {
      // 1. Resource conflicts (date-overlap aware across course durations)
      for (const tId of unit.teacher_ids) {
        const usedUnits = teacherSlotUsed.get(`${tId}_${slot.key}`) || [];
        if (
          usedUnits.some((u) =>
            doGroupListsOverlap(unit.class_groups, u.class_groups, groupRanges)
          )
        ) {
          return false;
        }
      }
      for (const cId of unit.class_ids) {
        if (classSlotUsed.has(`${cId}_${slot.key}`)) return false;
      }
      if (unit.room_id) {
        const rKey = `${unit.room_id}_${slot.key}`;
        const lessonMap = roomSlotLessons.get(rKey);
        const cap = roomCapacity.get(unit.room_id) ?? 1;
        if (lessonMap && !lessonMap.has(unit.lesson_id)) {
          let overlappingCount = 0;
          for (const otherUnit of lessonMap.values()) {
            if (doGroupListsOverlap(unit.class_groups, otherUnit.class_groups, groupRanges)) {
              overlappingCount++;
            }
          }
          if (overlappingCount >= cap) {
            return false;
          }
        }
      }

      // 2. Lesson daily limit & max days
      const lDayKey = `${unit.lesson_id}_${slot.day}`;
      const currentDayCount = lessonDayCount.get(lDayKey) || 0;
      let maxPerDay = unit.max_lessons_per_day;
      if (unit.grouping_type === "SEPARADAS") maxPerDay = 1;
      else if (unit.grouping_type === "DUPLAS") maxPerDay = Math.max(maxPerDay, 2);

      if (currentDayCount + 1 > maxPerDay) return false;

      const usedDays = lessonDaysUsed.get(unit.lesson_id) || new Set<string>();
      if (!usedDays.has(slot.day) && usedDays.size + 1 > unit.max_days_of_lessons) {
        return false;
      }

      // 3. Double lesson adjacency on the same day
      if (
        strictGrouping &&
        (unit.grouping_type === "DUPLAS" || unit.grouping_type === "SEQUENCIA")
      ) {
        const existingPos = lessonDayPositions.get(lDayKey) || [];
        if (existingPos.length > 0) {
          // Must be adjacent to at least one existing position on the same day and form a contiguous block
          const allPos = [...existingPos, slot.position].sort((a, b) => a - b);
          for (let i = 0; i < allPos.length - 1; i++) {
            if (allPos[i + 1] - allPos[i] !== 1) return false;
          }
        }
      }

      // 4. Consecutive days rule
      if (!unit.allow_consecutive_days) {
        const w = DAY_WEIGHTS[slot.day] || 0;
        for (const d of usedDays) {
          if (d === slot.day) continue;
          const dw = DAY_WEIGHTS[d] || 0;
          if (Math.abs(w - dw) === 1) return false;
        }
      }

      // 5. Teacher limits (max_lessons_day, max_lessons_level, max_lessons_group) & displacement - duration-overlap aware
      for (const tId of unit.teacher_ids) {
        const teacher = teacherMap.get(tId);
        if (!teacher) continue;
        const tdKey = `${tId}_${slot.day}`;
        const dayItems = teacherDayUnits.get(tdKey) || [];

        if (
          teacher.displacement === "NAO_PERMITIDO" &&
          unit.room_id != null
        ) {
          const hasAdjacentRoomChange = dayItems.some(
            (d) =>
              d.shift === slot.shift &&
              Math.abs(d.position - slot.position) === 1 &&
              d.unit.room_id != null &&
              d.unit.room_id !== unit.room_id &&
              doGroupListsOverlap(unit.class_groups, d.unit.class_groups, groupRanges)
          );
          if (hasAdjacentRoomChange) {
            return false;
          }
        }

        if (
          maxSimultaneousInRange(
            unit.date_range,
            dayItems.map((d) => d.unit.date_range)
          ) > teacher.max_lessons_day
        ) {
          return false;
        }

        for (const lvl of unit.class_levels) {
          const lvlRanges = dayItems
            .filter((d) => d.unit.class_levels.includes(lvl))
            .map((d) => d.unit.date_range);
          if (maxSimultaneousInRange(unit.date_range, lvlRanges) > teacher.max_lessons_level) {
            return false;
          }
        }

        for (const grp of unit.class_groups) {
          const grpRanges = dayItems
            .filter((d) => d.unit.class_groups.includes(grp))
            .map((d) => d.unit.date_range);
          if (maxSimultaneousInRange(unit.date_range, grpRanges) > teacher.max_lessons_group) {
            return false;
          }
        }
      }

      return true;
    };

    const doAssign = (unit: SolverLessonUnit, slot: SolverSlot) => {
      assignment.set(unit.key, slot.key);
      for (const tId of unit.teacher_ids) {
        const tsKey = `${tId}_${slot.key}`;
        const tsList = teacherSlotUsed.get(tsKey) || [];
        tsList.push(unit);
        teacherSlotUsed.set(tsKey, tsList);

        const tdKey = `${tId}_${slot.day}`;
        const dayList = teacherDayUnits.get(tdKey) || [];
        dayList.push({ unit, position: slot.position, shift: slot.shift });
        teacherDayUnits.set(tdKey, dayList);
      }
      for (const cId of unit.class_ids) {
        classSlotUsed.add(`${cId}_${slot.key}`);
      }
      if (unit.room_id) {
        const rKey = `${unit.room_id}_${slot.key}`;
        const map = roomSlotLessons.get(rKey) || new Map<number, SolverLessonUnit>();
        map.set(unit.lesson_id, unit);
        roomSlotLessons.set(rKey, map);
      }

      const lDayKey = `${unit.lesson_id}_${slot.day}`;
      lessonDayCount.set(lDayKey, (lessonDayCount.get(lDayKey) || 0) + 1);
      const lPos = lessonDayPositions.get(lDayKey) || [];
      lPos.push(slot.position);
      lessonDayPositions.set(lDayKey, lPos);

      const usedDays = lessonDaysUsed.get(unit.lesson_id) || new Set<string>();
      usedDays.add(slot.day);
      lessonDaysUsed.set(unit.lesson_id, usedDays);
    };

    const undoAssign = (unit: SolverLessonUnit, slot: SolverSlot) => {
      assignment.delete(unit.key);
      for (const tId of unit.teacher_ids) {
        const tsKey = `${tId}_${slot.key}`;
        const tsList = teacherSlotUsed.get(tsKey);
        if (tsList) {
          const idx = tsList.indexOf(unit);
          if (idx !== -1) tsList.splice(idx, 1);
          if (tsList.length === 0) teacherSlotUsed.delete(tsKey);
        }

        const tdKey = `${tId}_${slot.day}`;
        const dayList = teacherDayUnits.get(tdKey);
        if (dayList) {
          const idx = dayList.findIndex((d) => d.unit === unit);
          if (idx !== -1) dayList.splice(idx, 1);
          if (dayList.length === 0) teacherDayUnits.delete(tdKey);
        }
      }
      for (const cId of unit.class_ids) {
        classSlotUsed.delete(`${cId}_${slot.key}`);
      }
      if (unit.room_id) {
        const rKey = `${unit.room_id}_${slot.key}`;
        const map = roomSlotLessons.get(rKey);
        if (map && map.get(unit.lesson_id) === unit) {
          map.delete(unit.lesson_id);
          if (map.size === 0) roomSlotLessons.delete(rKey);
        }
      }

      const lDayKey = `${unit.lesson_id}_${slot.day}`;
      const newCount = (lessonDayCount.get(lDayKey) || 1) - 1;
      if (newCount <= 0) {
        lessonDayCount.delete(lDayKey);
        lessonDayPositions.delete(lDayKey);
        const usedDays = lessonDaysUsed.get(unit.lesson_id);
        if (usedDays) {
          usedDays.delete(slot.day);
          if (usedDays.size === 0) lessonDaysUsed.delete(unit.lesson_id);
        }
      } else {
        lessonDayCount.set(lDayKey, newCount);
        const lPos = lessonDayPositions.get(lDayKey);
        if (lPos) {
          const idx = lPos.indexOf(slot.position);
          if (idx !== -1) lPos.splice(idx, 1);
        }
      }
    };

    const scoreSlot = (unit: SolverLessonUnit, slot: SolverSlot): number => {
      let score = getSlotPenalty(unit, slot) * 100;

      // If DUPLAS and another unit of this lesson is already on this day at an adjacent slot, strongly reward!
      const lDayKey = `${unit.lesson_id}_${slot.day}`;
      const existingPos = lessonDayPositions.get(lDayKey) || [];
      if (unit.grouping_type === "DUPLAS" || unit.grouping_type === "SEQUENCIA") {
        if (existingPos.length >= 1 && existingPos.some((p) => Math.abs(p - slot.position) === 1)) {
          score -= 500;
        }
      }

      // Soft constraints for teachers: reduce_days, reduce_windows (per shift), min_lessons_day, displacement
      for (const tId of unit.teacher_ids) {
        const teacher = teacherMap.get(tId);
        if (!teacher) continue;
        const tdKey = `${tId}_${slot.day}`;
        const overlappingItems = (teacherDayUnits.get(tdKey) || []).filter((d) =>
          doGroupListsOverlap(unit.class_groups, d.unit.class_groups, groupRanges)
        );
        const currentLoad = overlappingItems.length;

        if (teacher.reduce_days) {
          if (currentLoad === 0) score += 25; // Penalty for starting a new day
          else score -= 15; // Reward for consolidating on an already active day
        }

        if (teacher.min_lessons_day > 1 && currentLoad > 0 && currentLoad < teacher.min_lessons_day) {
          score -= 60; // Help reach min_lessons_day on active days
        }

        if (teacher.reduce_windows) {
          const sameShiftPos = overlappingItems
            .filter((d) => d.shift === slot.shift)
            .map((d) => d.position);
          if (sameShiftPos.length > 0) {
            const minP = Math.min(...sameShiftPos, slot.position);
            const maxP = Math.max(...sameShiftPos, slot.position);
            const windows = maxP - minP + 1 - (sameShiftPos.length + 1);
            score += windows * 20;
          }
        }

        if (
          (teacher.displacement === "LENTO" || teacher.displacement === "MUITO_LENTO") &&
          unit.room_id != null
        ) {
          const adjRoomChange = overlappingItems.some(
            (d) =>
              d.shift === slot.shift &&
              Math.abs(d.position - slot.position) === 1 &&
              d.unit.room_id != null &&
              d.unit.room_id !== unit.room_id
          );
          if (adjRoomChange) {
            score += teacher.displacement === "MUITO_LENTO" ? 80 : 40;
          }
        }
      }

      return score;
    };

    // Step 1: Assign fixed / locked units first (explicitly locked units take priority)
    const fixedUnits = units
      .filter((u) => u.fixed_slot_key)
      .sort((a, b) => (a.is_locked === b.is_locked ? 0 : a.is_locked ? -1 : 1));
    const dynamicUnits = units.filter((u) => !u.fixed_slot_key);

    for (const u of fixedUnits) {
      const valid = validSlotsByUnit.get(u.key) || [];
      if (valid.length === 1 && canAssign(u, valid[0], false)) {
        doAssign(u, valid[0]);
      }
    }

    // Step 2: Sort dynamic units by MRV (Minimum Remaining Values) + DUPLAS priority
    const sortedDynamic = [...dynamicUnits].sort((a, b) => {
      const va = (validSlotsByUnit.get(a.key) || []).length;
      const vb = (validSlotsByUnit.get(b.key) || []).length;
      if (va !== vb) return va - vb;
      const aDouble = a.grouping_type === "DUPLAS" ? 0 : 1;
      const bDouble = b.grouping_type === "DUPLAS" ? 0 : 1;
      if (aDouble !== bDouble) return aDouble - bDouble;
      if (a.lesson_id !== b.lesson_id) return a.lesson_id - b.lesson_id;
      return a.lesson_index - b.lesson_index;
    });

    // Pass 1: Bounded backtracking with strict grouping & contiguous constraints
    const MAX_BACKTRACK_STEPS = 4000;
    const MAX_TIME_MS = 1500;
    const startTime = Date.now();
    let steps = 0;

    const backtrackStrict = (idx: number): boolean => {
      if (idx >= sortedDynamic.length) return true;
      if (steps >= MAX_BACKTRACK_STEPS || Date.now() - startTime > MAX_TIME_MS) {
        return false;
      }
      steps++;

      const unit = sortedDynamic[idx];
      const candidates = (validSlotsByUnit.get(unit.key) || [])
        .filter((s) => canAssign(unit, s, true))
        .sort((s1, s2) => scoreSlot(unit, s1) - scoreSlot(unit, s2));

      // Try up to top 6 candidates per node to keep search fast
      const branchLimit = Math.min(candidates.length, 6);
      for (let i = 0; i < branchLimit; i++) {
        const slot = candidates[i];
        doAssign(unit, slot);
        if (backtrackStrict(idx + 1)) {
          return true;
        }
        undoAssign(unit, slot);
      }

      return false;
    };

    const fullStrictSuccess = backtrackStrict(0);

    // If bounded backtracking did not find a complete strict solution, run greedy Pass 1 + Pass 2 fallback
    if (!fullStrictSuccess) {
      const remainingAfterStrict: SolverLessonUnit[] = [];
      for (const unit of sortedDynamic) {
        if (assignment.has(unit.key)) continue;
        const candidates = (validSlotsByUnit.get(unit.key) || []).filter((s) =>
          canAssign(unit, s, true)
        );
        if (candidates.length > 0) {
          candidates.sort((s1, s2) => scoreSlot(unit, s1) - scoreSlot(unit, s2));
          doAssign(unit, candidates[0]);
        } else {
          remainingAfterStrict.push(unit);
        }
      }

      // Pass 2: Fallback without strict contiguity for any remaining units so PARTIAL maximizes allocation
      for (const unit of remainingAfterStrict) {
        const candidates = (validSlotsByUnit.get(unit.key) || []).filter((s) =>
          canAssign(unit, s, false)
        );
        if (candidates.length > 0) {
          candidates.sort((s1, s2) => scoreSlot(unit, s1) - scoreSlot(unit, s2));
          doAssign(unit, candidates[0]);
        }
      }
    }

    return assignment;
  }

  private static diagnoseUnsatConstraints({
    units,
    slots,
    isSlotForbidden,
    teacherUnavailable,
    classUnavailable,
    roomUnavailable,
    classShifts,
    teacherMap,
    schoolClasses,
    rooms,
  }: {
    units: SolverLessonUnit[];
    slots: SolverSlot[];
    isSlotForbidden: (u: SolverLessonUnit, s: SolverSlot) => boolean;
    teacherUnavailable: Map<string, DateRange[]>;
    classUnavailable: Set<string>;
    roomUnavailable: Set<string>;
    classShifts: Map<number, string[]>;
    teacherMap: Map<
      number,
      {
        id: bigint;
        name: string;
        min_lessons_day: number;
        max_lessons_day: number;
      }
    >;
    schoolClasses: { id: bigint; name: string }[];
    rooms: { id: bigint; name: string; simultaneous_lessons: number }[];
  }): AuditError[] {
    const errors: AuditError[] = [];
    const days = new Set(slots.map((s) => s.day));
    const unitsByLesson = new Map<number, SolverLessonUnit[]>();
    const unitsByTeacher = new Map<number, SolverLessonUnit[]>();
    const unitsByClass = new Map<number, SolverLessonUnit[]>();

    for (const unit of units) {
      const lArr = unitsByLesson.get(unit.lesson_id) || [];
      lArr.push(unit);
      unitsByLesson.set(unit.lesson_id, lArr);

      for (const tId of unit.teacher_ids) {
        const tArr = unitsByTeacher.get(tId) || [];
        tArr.push(unit);
        unitsByTeacher.set(tId, tArr);
      }

      for (const cId of unit.class_ids) {
        const cArr = unitsByClass.get(cId) || [];
        cArr.push(unit);
        unitsByClass.set(cId, cArr);
      }
    }

    // 1. Lesson daily limit vs total units
    for (const [lessonId, lessonUnits] of unitsByLesson.entries()) {
      const first = lessonUnits[0];
      let maxPerDay = first.max_lessons_per_day;
      if (first.grouping_type === "SEPARADAS") maxPerDay = 1;
      if (first.grouping_type === "DUPLAS") maxPerDay = Math.max(maxPerDay, 2);

      const maxDays = Math.min(first.max_days_of_lessons, days.size);
      const capacity = maxPerDay * maxDays;

      if (lessonUnits.length > capacity) {
        errors.push({
          code: "LESSON_DAILY_LIMIT_TOO_LOW",
          lesson_id: lessonId,
          title: `Configuração de tempos inconsistente (${first.subject_name})`,
          message: `A aula de ${first.subject_name} possui mais tempos (${lessonUnits.length}) do que cabe nos limites de máximo por dia (${maxPerDay}) e máximo de dias (${maxDays}).`,
        });
      }
    }

    // 2. Teacher daily limit and availability
    for (const [teacherId, teacherUnits] of unitsByTeacher.entries()) {
      const teacher = teacherMap.get(teacherId);
      if (!teacher) continue;

      if (teacher.min_lessons_day > teacher.max_lessons_day) {
        errors.push({
          code: "TEACHER_MIN_GREATER_THAN_MAX",
          teacher_id: teacherId,
          title: `Limites inválidos para ${teacher.name}`,
          message: `O professor ${teacher.name} possui mínimo de aulas por dia (${teacher.min_lessons_day}) maior que o máximo (${teacher.max_lessons_day}).`,
        });
      }

      const capacity = teacher.max_lessons_day * days.size;
      // Compute peak simultaneous weekly load across overlapping course durations
      let peakWeeklyLoad = 0;
      for (const u of teacherUnits) {
        const simultaneousCount = maxSimultaneousInRange(
          u.date_range,
          teacherUnits.filter((other) => other !== u).map((other) => other.date_range)
        );
        if (simultaneousCount > peakWeeklyLoad) {
          peakWeeklyLoad = simultaneousCount;
        }
      }
      if (peakWeeklyLoad > capacity) {
        errors.push({
          code: "TEACHER_DAILY_LIMIT_TOO_LOW",
          teacher_id: teacherId,
          title: `Carga horária excessiva para ${teacher.name}`,
          message: `O professor ${teacher.name} possui ${peakWeeklyLoad} aulas simultâneas na semana, excedendo a capacidade do limite diário (${capacity}).`,
        });
      }

      // Check availability against peak simultaneous load per distinct course date range
      const checkedRangeKeys = new Set<string>();
      for (const u of teacherUnits) {
        const rKey = `${u.date_range.start_date || ""}_${u.date_range.end_date || ""}`;
        if (checkedRangeKeys.has(rKey)) continue;
        checkedRangeKeys.add(rKey);

        const simultaneousUnitsCount = teacherUnits.filter((other) =>
          doDateRangesOverlap(u.date_range, other.date_range)
        ).length;
        const unavailableCount = slots.filter((s) => {
          const ranges = teacherUnavailable.get(`${teacherId}_${s.period_id}_${s.day}`);
          return ranges && ranges.some((r) => doDateRangesOverlap(u.date_range, r));
        }).length;
        const availableCount = slots.length - unavailableCount;

        if (simultaneousUnitsCount > availableCount) {
          errors.push({
            code: "TEACHER_INSUFFICIENT_AVAILABILITY",
            teacher_id: teacherId,
            title: `Disponibilidade de ${teacher.name} insuficiente`,
            message: `O professor ${teacher.name} precisa lecionar ${simultaneousUnitsCount} tempos simultâneos na semana, mas possui apenas ${availableCount} horários disponíveis na sua grade.`,
          });
          break;
        }
      }
    }

    // 3. Class insufficient slots
    const classNameMap = new Map(schoolClasses.map((c) => [Number(c.id), c.name]));
    for (const [classId, classUnits] of unitsByClass.entries()) {
      const className = classNameMap.get(classId);
      if (!className) continue;

      const allowedShifts = classShifts.get(classId) || [];
      const classSlots = slots.filter(
        (s) =>
          (allowedShifts.length === 0 || allowedShifts.includes(s.shift)) &&
          !classUnavailable.has(`${classId}_${s.period_id}_${s.day}`)
      );

      if (classUnits.length > classSlots.length) {
        errors.push({
          code: "CLASS_INSUFFICIENT_SLOTS",
          class_id: classId,
          title: `Aulas excessivas na turma ${className}`,
          message: `A turma ${className} tem ${classUnits.length} tempos de aula cadastrados, mas possui apenas ${classSlots.length} períodos disponíveis na grade.`,
        });
      }
    }

    // 3b. Room insufficient capacity / availability
    const roomMap = new Map(rooms.map((r) => [Number(r.id), r]));
    const unitsByRoom = new Map<number, SolverLessonUnit[]>();
    for (const unit of units) {
      if (!unit.room_id) continue;
      const rArr = unitsByRoom.get(unit.room_id) || [];
      rArr.push(unit);
      unitsByRoom.set(unit.room_id, rArr);
    }
    for (const [roomId, roomUnits] of unitsByRoom.entries()) {
      const room = roomMap.get(roomId);
      if (!room) {
        errors.push({
          code: "ROOM_INACTIVE_OR_MISSING",
          lesson_id: roomUnits[0]?.lesson_id,
          title: "Sala inativa ou inexistente",
          message: `Há aulas vinculadas a uma sala inativa ou inexistente (ID ${roomId}).`,
        });
        continue;
      }
      const availableRoomSlots = slots.filter(
        (s) => !roomUnavailable.has(`${roomId}_${s.period_id}_${s.day}`)
      ).length;
      const roomWeeklyCap = availableRoomSlots * Math.max(1, room.simultaneous_lessons);
      let peakRoomLoad = 0;
      for (const u of roomUnits) {
        const sim = maxSimultaneousInRange(
          u.date_range,
          roomUnits.filter((o) => o !== u).map((o) => o.date_range)
        );
        if (sim > peakRoomLoad) peakRoomLoad = sim;
      }
      if (peakRoomLoad > roomWeeklyCap) {
        errors.push({
          code: "ROOM_INSUFFICIENT_AVAILABILITY",
          lesson_id: roomUnits[0]?.lesson_id,
          title: `Capacidade insuficiente na sala ${room.name}`,
          message: `A sala ${room.name} possui ${peakRoomLoad} tempos simultâneos na semana, excedendo sua capacidade disponível (${roomWeeklyCap}).`,
        });
      }
    }

    // 4. Units with no common compatible slots (teacher + class + room)
    for (const unit of units) {
      const validSlots = slots.filter((s) => !isSlotForbidden(unit, s));
      if (validSlots.length === 0) {
        const tNames = unit.teacher_ids
          .map((id) => teacherMap.get(id)?.name)
          .filter(Boolean)
          .join(", ");
        const cNames = unit.class_ids
          .map((id) => classNameMap.get(id))
          .filter(Boolean)
          .join(", ");

        errors.push({
          code: "LESSON_NO_COMMON_SLOTS",
          lesson_id: unit.lesson_id,
          title: `Conflito de horários: ${unit.subject_name}`,
          message: `A aula de ${unit.subject_name} (${cNames}) não possui nenhum horário compatível onde o professor (${tNames}) e a turma estejam simultaneamente disponíveis.`,
        });
      }
    }

    if (errors.length === 0) {
      errors.push({
        code: "UNSATISFIABLE_CONSTRAINTS",
        title: "Conflito de Regras",
        message:
          "Não foi possível alocar todas as aulas respeitando simultaneamente todas as restrições de professores, salas e turmas.",
      });
    }

    return errors;
  }
}

export class ScheduleGenerationService {
  static async run({
    projectId,
    user,
    persist = true,
    classIds = null,
  }: {
    projectId: bigint;
    user: Parameters<typeof PlanService.isSubscriptionActive>[0];
    persist?: boolean;
    classIds?: number[] | null;
  }) {
    if (user && !(await PlanService.isSubscriptionActive(user))) {
      throw new Error("Você precisa de uma assinatura ativa para gerar horários.");
    }

    const now = new Date();
    const run = await prisma.solver_schedulegenerationrun.create({
      data: {
        project_id: projectId,
        created_by_id: user ? user.id : null,
        status: "RUNNING",
        diagnostics: {},
        started_at: now,
      },
    });

    const result = await ScheduleSolver.solve(projectId, classIds);
    const finishedAt = new Date();

    const updatedRun = await prisma.solver_schedulegenerationrun.update({
      where: { id: run.id },
      data: {
        status: result.status,
        objective_value: result.objective_value,
        diagnostics: result.diagnostics as object,
        finished_at: finishedAt,
      },
    });

    if (
      persist &&
      (result.status === "SATISFIABLE" || result.status === "PARTIAL") &&
      result.entries.length > 0
    ) {
      await prisma.solver_generatedscheduleentry.createMany({
        data: result.entries.map((entry) => ({
          run_id: updatedRun.id,
          lesson_id: BigInt(entry.lesson_id),
          lesson_index: entry.lesson_index,
          school_class_id: BigInt(entry.school_class_id),
          teacher_id: entry.teacher_id ? BigInt(entry.teacher_id) : null,
          room_id: entry.room_id ? BigInt(entry.room_id) : null,
          period_id: BigInt(entry.period_id),
          day_of_week: entry.day_of_week,
          is_locked: entry.is_locked,
          created_at: finishedAt,
        })),
      });
    }

    return {
      run: {
        id: Number(updatedRun.id),
        status: updatedRun.status,
        objective_value: updatedRun.objective_value,
        diagnostics: updatedRun.diagnostics,
        started_at: updatedRun.started_at,
        finished_at: updatedRun.finished_at,
      },
      entries: result.entries,
    };
  }
}
