import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser, getActiveProject } from "@/lib/auth";
import { ACTIVE_RUN_STATUSES } from "@/lib/schedule/collision-engine";
import { toIsoDateStr } from "@/lib/schedule/group-helpers";
import { AccessControlService } from "@/lib/services/access-control";

export async function GET() {
  try {
    const user = await getCurrentUser();
    const project = await getActiveProject(user);
    if (!user || !project) {
      return NextResponse.json(
        { ok: false, message: "Selecione um projeto ativo." },
        { status: 400 }
      );
    }

    const [teachers, lessons, teacherAvs, roomAvs, classAvs, latestRun] =
      await Promise.all([
        prisma.teachers_teacher.findMany({
          where: { project_id: project.id, active: true },
          orderBy: { name: "asc" },
        }),
        prisma.lessons_lesson.findMany({
          where: {
            project_id: project.id,
            active: true,
            subjects_subject: {
              groups_group: { status: { not: "INACTIVE" } },
            },
          },
          include: {
            subjects_subject: true,
            lessons_lesson_classes: {
              include: { classes_schoolclass: true },
            },
            lessons_lesson_teachers: {
              include: { teachers_teacher: true },
            },
          },
          orderBy: { id: "asc" },
        }),
        prisma.availability_teacheravailability.findMany({
          where: { teachers_teacher: { project_id: project.id } },
        }),
        prisma.availability_roomavailability.findMany({
          where: { rooms_room: { project_id: project.id } },
        }),
        prisma.availability_schoolclassavailability.findMany({
          where: { classes_schoolclass: { project_id: project.id } },
        }),
        prisma.solver_schedulegenerationrun.findFirst({
          where: {
            project_id: project.id,
            status: { in: [...ACTIVE_RUN_STATUSES] },
          },
          orderBy: [{ finished_at: "desc" }, { started_at: "desc" }],
          include: {
            solver_generatedscheduleentry: {
              include: {
                classes_schoolclass: true,
                lessons_lesson: {
                  include: {
                    subjects_subject: true,
                    lessons_lesson_teachers: true,
                  },
                },
              },
            },
          },
        }),
      ]);

    return NextResponse.json({
      ok: true,
      teachers: teachers.map((t) => ({
        id: Number(t.id),
        name: t.name,
        max_lessons_day: t.max_lessons_day,
        min_lessons_day: t.min_lessons_day,
        max_lessons_level: t.max_lessons_level,
        max_lessons_group: t.max_lessons_group,
        displacement: t.displacement,
        reduce_days: t.reduce_days,
        reduce_windows: t.reduce_windows,
      })),
      lessons: lessons.map((l) => {
        const classObjs = l.lessons_lesson_classes.map(
          (lc) => lc.classes_schoolclass
        );
        const teacherObjs = l.lessons_lesson_teachers.map(
          (lt) => lt.teachers_teacher
        );
        const effectiveRoomId = l.room_id
          ? Number(l.room_id)
          : l.subjects_subject?.room_id
          ? Number(l.subjects_subject.room_id)
          : null;

        return {
          id: Number(l.id),
          number_of_lessons: l.number_of_lessons,
          subject_id: Number(l.subject_id),
          subject_name: l.subjects_subject.name,
          subject_color: l.subjects_subject.color || "#1e293b",
          room_id: effectiveRoomId,
          class_ids: classObjs.map((c) => Number(c.id)),
          class_names: classObjs.map((c) => c.name).join(", "),
          class_groups: Array.from(
            new Set(classObjs.map((c) => Number(c.group_id)))
          ),
          class_levels: Array.from(new Set(classObjs.map((c) => c.level))),
          teacher_ids: teacherObjs.map((t) => Number(t.id)),
          teacher_names: teacherObjs
            .map((t) => t.short_name || t.name)
            .join(", "),
          max_lessons_per_day: l.max_lessons_per_day,
          max_days_of_lessons: l.max_days_of_lessons,
          allow_consecutive_days: l.allow_consecutive_days,
          grouping_type: l.grouping_type,
        };
      }),
      teacherAvailabilities: teacherAvs.map((av) => ({
        teacher_id: Number(av.teacher_id),
        period_id: Number(av.period_id),
        day_of_week: av.day_of_week,
        status: av.status,
        valid_from: toIsoDateStr(av.valid_from),
        valid_until: toIsoDateStr(av.valid_until),
      })),
      roomAvailabilities: roomAvs.map((av) => ({
        room_id: Number(av.room_id),
        period_id: Number(av.period_id),
        day_of_week: av.day_of_week,
        status: av.status,
      })),
      classAvailabilities: classAvs.map((av) => ({
        school_class_id: Number(av.school_class_id),
        period_id: Number(av.period_id),
        day_of_week: av.day_of_week,
        status: av.status,
      })),
      savedEntries: latestRun
        ? latestRun.solver_generatedscheduleentry.map((e) => ({
            lesson_id: Number(e.lesson_id),
            lesson_index: e.lesson_index,
            school_class_id: Number(e.school_class_id),
            school_class_name: e.classes_schoolclass.name,
            period_id: Number(e.period_id),
            day_of_week: e.day_of_week,
            is_locked: e.is_locked,
            room_id: e.room_id
              ? Number(e.room_id)
              : e.lessons_lesson.subjects_subject?.room_id
              ? Number(e.lessons_lesson.subjects_subject.room_id)
              : null,
            teacher_ids: e.lessons_lesson.lessons_lesson_teachers.map((lt) =>
              Number(lt.teacher_id)
            ),
          }))
        : [],
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "Erro ao carregar dados da grade horária.";
    return NextResponse.json({ ok: false, message }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const user = await getCurrentUser();
    const project = await getActiveProject(user);
    if (!user || !project) {
      return NextResponse.json(
        { ok: false, message: "Selecione um projeto ativo." },
        { status: 400 }
      );
    }

    const body = await request.json();
    const teacherId = Number(body.teacher_id);
    const groupId = body.group_id ? Number(body.group_id) : null;
    if (!teacherId) {
      return NextResponse.json(
        { ok: false, message: "Professor inválido." },
        { status: 400 }
      );
    }

    const teacher = await prisma.teachers_teacher.findFirst({
      where: { id: BigInt(teacherId), project_id: project.id },
      select: { id: true, name: true },
    });
    if (!teacher) {
      return NextResponse.json(
        { ok: false, message: "Professor não encontrado neste projeto." },
        { status: 404 }
      );
    }

    if (!AccessControlService.isProjectAdmin(user, project)) {
      if (
        !groupId ||
        !(await AccessControlService.canManageGroupIds(user, project, [
          BigInt(groupId),
        ]))
      ) {
        return NextResponse.json(
          {
            ok: false,
            message:
              "Você não tem permissão para alterar restrições de docentes deste curso.",
          },
          { status: 403 }
        );
      }
    }

    const minLessonsDay = Math.max(1, Number(body.min_lessons_day ?? 1));
    const maxLessonsDay = Math.max(
      minLessonsDay,
      Number(body.max_lessons_day ?? 5)
    );
    const maxLessonsLevel = Math.max(1, Number(body.max_lessons_level ?? 2));
    const maxLessonsGroup = Math.max(1, Number(body.max_lessons_group ?? 2));
    const allowedDisplacements = new Set([
      "NORMAL",
      "LENTO",
      "MUITO_LENTO",
      "NAO_PERMITIDO",
    ]);
    const displacement = allowedDisplacements.has(body.displacement)
      ? body.displacement
      : "NORMAL";

    const updated = await prisma.teachers_teacher.update({
      where: { id: teacher.id },
      data: {
        min_lessons_day: minLessonsDay,
        max_lessons_day: maxLessonsDay,
        max_lessons_level: maxLessonsLevel,
        max_lessons_group: maxLessonsGroup,
        displacement,
        reduce_days: Boolean(body.reduce_days),
        reduce_windows: Boolean(body.reduce_windows),
        updated_at: new Date(),
      },
    });

    return NextResponse.json({
      ok: true,
      message: `Restrições de ${updated.name} atualizadas com sucesso.`,
      teacher: {
        id: Number(updated.id),
        name: updated.name,
        min_lessons_day: updated.min_lessons_day,
        max_lessons_day: updated.max_lessons_day,
        max_lessons_level: updated.max_lessons_level,
        max_lessons_group: updated.max_lessons_group,
        displacement: updated.displacement,
        reduce_days: updated.reduce_days,
        reduce_windows: updated.reduce_windows,
      },
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "Erro ao atualizar restrições do docente.";
    return NextResponse.json({ ok: false, message }, { status: 400 });
  }
}

export async function PUT(request: Request) {
  try {
    const user = await getCurrentUser();
    const project = await getActiveProject(user);
    if (!user || !project) {
      return NextResponse.json(
        { ok: false, message: "Selecione um projeto ativo." },
        { status: 400 }
      );
    }

    const body = await request.json();
    const lessonId = Number(body.lesson_id);
    if (!lessonId) {
      return NextResponse.json(
        { ok: false, message: "Aula/disciplina inválida." },
        { status: 400 }
      );
    }

    const existing = await prisma.lessons_lesson.findFirst({
      where: { id: BigInt(lessonId), project_id: project.id },
      include: {
        subjects_subject: { select: { name: true } },
        lessons_lesson_classes: {
          include: { classes_schoolclass: { select: { group_id: true } } },
        },
      },
    });
    if (!existing) {
      return NextResponse.json(
        { ok: false, message: "Aula não encontrada neste projeto." },
        { status: 404 }
      );
    }

    const groupIds = existing.lessons_lesson_classes.map(
      (lc) => lc.classes_schoolclass.group_id
    );
    if (
      !AccessControlService.isProjectAdmin(user, project) &&
      !(await AccessControlService.canManageGroupIds(user, project, groupIds))
    ) {
      return NextResponse.json(
        {
          ok: false,
          message:
            "Você não tem permissão para alterar disciplinas deste curso.",
        },
        { status: 403 }
      );
    }

    const numberOfLessons = Math.max(1, Number(body.number_of_lessons ?? 1));
    const maxLessonsPerDay = Math.max(
      1,
      Number(body.max_lessons_per_day ?? 2)
    );
    const maxDaysOfLessons = Math.max(
      1,
      Number(body.max_days_of_lessons ?? 5)
    );
    const allowedGroupings = new Set([
      "INDIFERENTE",
      "DUPLAS",
      "SEPARADAS",
      "SEQUENCIA",
    ]);
    const groupingType = allowedGroupings.has(body.grouping_type)
      ? body.grouping_type
      : "INDIFERENTE";

    let roomId: bigint | null = null;
    if (body.room_id !== null && body.room_id !== undefined && body.room_id !== "") {
      const rId = BigInt(body.room_id);
      const roomExists = await prisma.rooms_room.findFirst({
        where: { id: rId, project_id: project.id },
        select: { id: true },
      });
      if (!roomExists) {
        return NextResponse.json(
          { ok: false, message: "Sala selecionada não pertence ao projeto." },
          { status: 400 }
        );
      }
      roomId = rId;
    }

    const updated = await prisma.lessons_lesson.update({
      where: { id: existing.id },
      data: {
        number_of_lessons: numberOfLessons,
        max_lessons_per_day: maxLessonsPerDay,
        max_days_of_lessons: maxDaysOfLessons,
        grouping_type: groupingType,
        allow_consecutive_days: Boolean(body.allow_consecutive_days),
        room_id: roomId,
        updated_at: new Date(),
      },
    });

    return NextResponse.json({
      ok: true,
      id: Number(updated.id),
      message: `Regras da disciplina ${existing.subjects_subject.name} atualizadas com sucesso.`,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "Erro ao atualizar regras da disciplina.";
    return NextResponse.json({ ok: false, message }, { status: 400 });
  }
}
