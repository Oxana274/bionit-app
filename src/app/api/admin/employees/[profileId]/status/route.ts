import { NextResponse } from "next/server";
import { assertAdmin } from "@/lib/data/loaders";
import { isDemoMode } from "@/lib/env";
import { adminRest } from "@/lib/supabase/admin";
import { getAccessTokenFromCookies } from "@/lib/supabase/server";

type EmployeeStatus = "active" | "inactive" | "archived";

export async function PATCH(
  request: Request,
  { params }: { params: { profileId: string } }
) {
  const token = getAccessTokenFromCookies();
  if (!token) return NextResponse.json({ error: "Требуется авторизация." }, { status: 401 });

  const body = await request.json().catch(() => null) as { status?: EmployeeStatus } | null;
  if (!body?.status || !["active", "inactive", "archived"].includes(body.status)) {
    return NextResponse.json({ error: "Некорректный статус сотрудника." }, { status: 400 });
  }

  try {
    const actor = await assertAdmin(token);
    if (actor.id === params.profileId) {
      return NextResponse.json({ error: "Нельзя деактивировать или архивировать собственную учётную запись." }, { status: 400 });
    }
    if (isDemoMode) {
      return NextResponse.json({ id: params.profileId, status: body.status });
    }

    const actorRows = await adminRest.dbRequest<Array<{ company_id: string }>>(
      `profiles?id=eq.${encodeURIComponent(actor.id)}&select=company_id&limit=1`
    );
    const companyId = actorRows[0]?.company_id;
    if (!companyId) throw new Error("Не удалось определить компанию администратора.");

    const targetRows = await adminRest.dbRequest<Array<{ id: string; auth_user_id: string | null; status: EmployeeStatus }>>(
      `profiles?id=eq.${encodeURIComponent(params.profileId)}&company_id=eq.${encodeURIComponent(companyId)}&select=id,auth_user_id,status&limit=1`
    );
    const target = targetRows[0];
    if (!target) return NextResponse.json({ error: "Сотрудник не найден." }, { status: 404 });

    // Сначала блокируем/разблокируем вход в Supabase Auth. Если обновление профиля
    // завершится ошибкой, ниже выполняется попытка вернуть прежнее состояние Auth.
    if (target.auth_user_id) {
      await adminRest.updateUser(target.auth_user_id, {
        ban_duration: body.status === "active" ? "none" : "876000h"
      });
    }

    try {
      await adminRest.dbRequest(
        `profiles?id=eq.${encodeURIComponent(target.id)}&company_id=eq.${encodeURIComponent(companyId)}`,
        {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ status: body.status, updated_at: new Date().toISOString() })
        }
      );
    } catch (error) {
      if (target.auth_user_id) {
        try {
          await adminRest.updateUser(target.auth_user_id, {
            ban_duration: target.status === "active" ? "none" : "876000h"
          });
        } catch (rollbackError) {
          console.error("Failed to rollback Auth ban after profile status update failure:", rollbackError);
        }
      }
      throw error;
    }

    return NextResponse.json({ id: target.id, status: body.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Не удалось изменить статус сотрудника.";
    console.error("PATCH employee status:", error);
    return NextResponse.json({ error: message }, { status: message.includes("прав") ? 403 : 400 });
  }
}
