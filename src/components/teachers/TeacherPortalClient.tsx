"use client";

import React, { useState } from "react";
import { useUI } from "@/components/ui/UIProvider";
import {
  type TeacherRegisteredLesson,
  getNextTeacherAvailabilityStatus,
  getAvailabilityStatusMeta,
  formatCourseValidity,
  formatCompactCourseValidity,
} from "@/lib/schedule/availability-helpers";

const SHIFT_LABELS: Record<string, string> = {
  MORNING: "Manhã",
  MANHÃ: "Manhã",
  AFTERNOON: "Tarde",
  TARDE: "Tarde",
  EVENING: "Noite",
  NOITE: "Noite",
  EVENING_EXTRA: "Noite Extra",
  FULLDAY: "Integral",
};

const SHIFT_CSS: Record<string, string> = {
  MORNING: "shift-morning",
  MANHÃ: "shift-morning",
  AFTERNOON: "shift-afternoon",
  TARDE: "shift-afternoon",
  EVENING: "shift-evening",
  NOITE: "shift-evening",
  EVENING_EXTRA: "shift-evening",
  FULLDAY: "shift-fullday",
};

export function TeacherPortalClient({
  token,
  teacher,
  project,
  days,
  periods,
  initialStatusMap,
  initialValidFrom,
  initialValidUntil,
  registeredLessonsMap = {},
}: {
  token: string;
  teacher: {
    id: number;
    name: string;
    short_name: string;
    email: string;
    color: string;
  };
  project: {
    name: string;
    institution_name: string;
  };
  days: { code: string; label: string }[];
  periods: {
    id: number;
    name: string;
    start_time: string;
    end_time: string;
    shift: string;
  }[];
  initialStatusMap: Record<string, string>;
  initialValidFrom: string;
  initialValidUntil: string;
  registeredLessonsMap?: Record<string, TeacherRegisteredLesson[]>;
}) {
  const { startLoading, stopLoading, showToast } = useUI();

  const [name, setName] = useState(teacher.name);
  const [shortName, setShortName] = useState(teacher.short_name);
  const [email, setEmail] = useState(teacher.email);
  const [color, setColor] = useState(teacher.color);

  const [statusMap, setStatusMap] =
    useState<Record<string, string>>(initialStatusMap);
  const [validFrom, setValidFrom] = useState(initialValidFrom);
  const [validUntil, setValidUntil] = useState(initialValidUntil);
  const [saving, setSaving] = useState(false);

  const toggleCell = (periodId: number, dayCode: string) => {
    const key = `${periodId}_${dayCode}`;
    const current = statusMap[key] || "AVAILABLE";
    const next = getNextTeacherAvailabilityStatus(current);
    setStatusMap((prev) => ({ ...prev, [key]: next }));
  };

  const toggleEntireDay = (dayCode: string) => {
    const allUnavailable = periods.every(
      (p) => (statusMap[`${p.id}_${dayCode}`] || "AVAILABLE") === "UNAVAILABLE"
    );
    const targetStatus = allUnavailable ? "AVAILABLE" : "UNAVAILABLE";
    setStatusMap((prev) => {
      const next = { ...prev };
      for (const p of periods) {
        next[`${p.id}_${dayCode}`] = targetStatus;
      }
      return next;
    });
  };

  const toggleEntireShift = (shift: string) => {
    const shiftPeriods = periods.filter((p) => p.shift === shift);
    const allUnavailable = shiftPeriods.every((p) =>
      days.every(
        (d) => (statusMap[`${p.id}_${d.code}`] || "AVAILABLE") === "UNAVAILABLE"
      )
    );
    const targetStatus = allUnavailable ? "AVAILABLE" : "UNAVAILABLE";
    setStatusMap((prev) => {
      const next = { ...prev };
      for (const p of shiftPeriods) {
        for (const d of days) {
          next[`${p.id}_${d.code}`] = targetStatus;
        }
      }
      return next;
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    startLoading();
    try {
      const res = await fetch(`/api/portal/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          short_name: shortName,
          email,
          color,
          statusMap,
          validFrom: validFrom || null,
          validUntil: validUntil || null,
        }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        showToast(data.message, "success");
      } else {
        showToast(data.message || "Erro ao salvar preferências.", "danger");
      }
    } finally {
      setSaving(false);
      stopLoading();
    }
  };

  const shiftsOrder = Array.from(new Set(periods.map((p) => p.shift)));

  return (
    <div className="min-vh-100 bg-body-tertiary py-4">
      <div className="container" style={{ maxWidth: 880 }}>
        <div className="card border-0 shadow-sm mb-3">
          <div className="card-body p-3 p-md-4 d-flex justify-content-between align-items-center flex-wrap gap-3">
            <div>
              <span className="badge bg-primary-subtle text-primary mb-1">
                Portal Exclusivo do Docente • {project.institution_name}
              </span>
              <h4 className="fw-bold mb-1">
                Preferências de Horário — {project.name}
              </h4>
              <small className="text-muted">
                Clique nos horários para alternar entre Disponível, Indesejado,
                Indisponível e Aula
              </small>
            </div>
            <div className="d-flex flex-wrap gap-2">
              <span className="badge bg-success-subtle text-success border border-success-subtle px-2 py-2">
                Disponível
              </span>
              <span className="badge bg-warning text-dark px-2 py-2">
                Indesejado
              </span>
              <span className="badge bg-danger text-white px-2 py-2">
                Indisponível
              </span>
              <span className="badge bg-primary text-white px-2 py-2">
                Aula
              </span>
            </div>
          </div>
        </div>

        <form onSubmit={handleSave}>
          <div className="card border-0 shadow-sm mb-3">
            <div className="card-header bg-white border-bottom py-3">
              <h6 className="fw-bold mb-0">1. Confirme seus Dados Docentes</h6>
            </div>
            <div className="card-body p-3 p-md-4">
              <div className="row g-3">
                <div className="col-12 col-md-5">
                  <label className="form-label small fw-semibold">
                    Nome Completo
                  </label>
                  <input
                    type="text"
                    className="form-control form-control-sm"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <div className="col-6 col-md-3">
                  <label className="form-label small fw-semibold">
                    Nome Abreviado / Sigla
                  </label>
                  <input
                    type="text"
                    className="form-control form-control-sm"
                    required
                    value={shortName}
                    onChange={(e) => setShortName(e.target.value)}
                  />
                </div>
                <div className="col-6 col-md-3">
                  <label className="form-label small fw-semibold">E-mail</label>
                  <input
                    type="email"
                    className="form-control form-control-sm"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="col-12 col-md-1">
                  <label className="form-label small fw-semibold">Cor</label>
                  <input
                    type="color"
                    className="form-control form-control-sm form-control-color w-100"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="card border-0 shadow-sm mb-4">
            <div className="card-header bg-white border-bottom py-3 d-flex justify-content-between align-items-center flex-wrap gap-2">
              <h6 className="fw-bold mb-0">
                2. Clique nos horários abaixo para informar sua disponibilidade
              </h6>
              <div className="d-flex flex-wrap gap-2 align-items-center">
                <small className="text-muted">Vigência (opcional):</small>
                <input
                  type="date"
                  className="form-control form-control-sm"
                  style={{ width: 140 }}
                  value={validFrom}
                  onChange={(e) => setValidFrom(e.target.value)}
                />
                <span className="small text-muted">até</span>
                <input
                  type="date"
                  className="form-control form-control-sm"
                  style={{ width: 140 }}
                  value={validUntil}
                  onChange={(e) => setValidUntil(e.target.value)}
                />
              </div>
            </div>
            <div className="card-body p-3">
              <div className="table-responsive">
                <table className="table table-bordered availability-table mb-0">
                  <thead className="table-light text-center">
                    <tr>
                      <th style={{ width: 110 }}>Horário</th>
                      {days.map((d) => (
                        <th key={d.code}>
                          <div className="d-flex flex-column align-items-center gap-1 py-1">
                            <span>{d.label}</span>
                            <button
                              type="button"
                              className="btn btn-outline-secondary btn-sm py-0 px-2"
                              style={{ fontSize: "0.65rem" }}
                              onClick={() => toggleEntireDay(d.code)}
                            >
                              Alternar Dia
                            </button>
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {shiftsOrder.map((shift) => {
                      const shiftPeriods = periods.filter(
                        (p) => p.shift === shift
                      );
                      return (
                        <React.Fragment key={shift}>
                          <tr
                            className={`shift-row ${
                              SHIFT_CSS[shift] || "shift-morning"
                            }`}
                          >
                            <td colSpan={days.length + 1} className="px-3">
                              <div className="d-flex justify-content-between align-items-center">
                                <span>
                                  <i className="bi bi-clock-history me-2" />
                                  Turno: {SHIFT_LABELS[shift] || shift}
                                </span>
                                <button
                                  type="button"
                                  className="btn btn-outline-dark btn-sm py-0 px-2"
                                  style={{ fontSize: "0.7rem" }}
                                  onClick={() => toggleEntireShift(shift)}
                                >
                                  Alternar Turno
                                </button>
                              </div>
                            </td>
                          </tr>
                          {shiftPeriods.map((p) => (
                            <tr key={p.id}>
                              <td className="bg-light px-2">
                                <span className="fw-semibold d-block">
                                  {p.name}
                                </span>
                                <small className="text-muted">
                                  {p.start_time} - {p.end_time}
                                </small>
                              </td>
                              {days.map((d) => {
                                const key = `${p.id}_${d.code}`;
                                const st = statusMap[key] || "AVAILABLE";
                                const { cls, label } =
                                  getAvailabilityStatusMeta(st);
                                const regLessons =
                                  registeredLessonsMap[key] || [];
                                const tooltipText =
                                  regLessons.length > 0
                                    ? regLessons
                                        .map(
                                          (rl) =>
                                            `${rl.subject_name} (${rl.class_name}${
                                              rl.course_name
                                                ? ` • ${rl.course_name}`
                                                : ""
                                            }) — Vigência: ${formatCourseValidity(
                                              rl
                                            )}`
                                        )
                                        .join("\n")
                                    : undefined;
                                return (
                                  <td key={d.code}>
                                    <div
                                      className={`availability-chip ${cls}`}
                                      title={tooltipText}
                                      onClick={() => toggleCell(p.id, d.code)}
                                    >
                                      <span>{label}</span>
                                      {regLessons.map((rl, idx) => (
                                        <div
                                          key={idx}
                                          className="availability-registered-lesson"
                                        >
                                          <small className="fw-semibold text-truncate">
                                            <i className="bi bi-journal-bookmark-fill me-1" />
                                            {rl.subject_short_name} •{" "}
                                            {rl.class_name}
                                          </small>
                                          <small className="text-truncate">
                                            {formatCompactCourseValidity(rl)}
                                            {rl.course_name
                                              ? ` • ${rl.course_name}`
                                              : ""}
                                          </small>
                                        </div>
                                      ))}
                                    </div>
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="card-footer bg-white border-top py-3 px-4 text-end">
              <button
                type="submit"
                className="btn btn-primary px-5 py-2 fw-bold shadow-sm"
                disabled={saving}
              >
                {saving ? (
                  <span className="spinner-border spinner-border-sm me-2" />
                ) : (
                  <i className="bi bi-check2-circle me-2" />
                )}
                Salvar Minhas Disponibilidades
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
