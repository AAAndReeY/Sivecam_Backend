import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { User } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { CreateUserDto, FilterUserDto, UpdateUserDto } from './dto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  ADMIN_LOGOUT,
  DEVICE_RESET,
  MOBILE_ONLY_ENABLED,
  OUT_OF_SCHEDULE,
  SESSION_LIMIT_REDUCED,
  SessionEventsService,
  USER_DISABLED,
} from '../session-events';
import { paginationHelper, timezoneHelper } from '../../common/helpers';
import { AccessSchedule, checkSchedule, hasSchedule } from '../auth/access-schedule';

type Caller = { system_slug: string | null; username: string };

@Injectable()
export class UserService {
  private select = {
    id: true,
    name: true,
    lastname: true,
    username: true,
    email: true,
    dni: true,
    phone: true,
    max_sessions: true,
    mobile_only: true,
    network_access: true,
    device_info: true,
    device_bound_at: true,
    access_start: true,
    access_end: true,
    access_days: true,
    show_location_pin: true,
    custom_role_id: true,
    custom_role: {
      select: { id: true, name: true, system_slug: true },
    },
    deleted_at: true,
  };

  // Duración del token web: una sesión web más antigua ya no sirve aunque no se haya revocado
  private readonly webSessionTtlMs: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sessionEvents: SessionEventsService,
    config: ConfigService,
  ) {
    this.webSessionTtlMs = parseDurationMs(config.get<string>('JWT_EXPIRES_IN')) ?? 8 * 60 * 60 * 1000;
  }

  async create(dto: CreateUserDto, caller?: Caller): Promise<User> {
    const customRole = await this.prisma.customRole.findFirst({
      where: { id: dto.custom_role_id, deleted_at: null },
      select: { system_slug: true, name: true },
    });
    if (!customRole) throw new BadRequestException('Rol personalizado no encontrado');

    if (customRole.system_slug === 'SUPERADMIN' && caller?.system_slug !== 'SUPERADMIN') {
      throw new ForbiddenException('Solo un Superadmin puede crear cuentas Superadmin');
    }

    const { password, ...res } = dto;
    Object.assign(res, this.normalizeSchedule(res));
    try {
      const user = await this.prisma.user.create({
        data: {
          ...res,
          max_sessions: res.mobile_only ? 1 : res.max_sessions ?? (customRole.system_slug === 'OPERATOR' ? 50 : 1),
          password: bcrypt.hashSync(password, 10),
          created_at: timezoneHelper(),
          updated_at: timezoneHelper(),
        },
      });
      await this.audit.log({
        action: 'CREATE',
        entity: 'User',
        entity_id: user.id,
        changes: {
          username: dto.username,
          custom_role: customRole.name,
          name: dto.name,
          lastname: dto.lastname,
          ...(dto.mobile_only && { mobile_only: true }),
          ...(dto.network_access && { network_access: dto.network_access }),
          ...(hasSchedule(res) && { access_start: res.access_start, access_end: res.access_end, access_days: res.access_days }),
        },
        performed_by: caller?.username,
      });
      return await this.getUserById(user.id);
    } catch (e) {
      this.handlePrismaError(e);
    }
  }

  async findAll(dto: FilterUserDto): Promise<any> {
    const { search, custom_role_id, ...pagination } = dto;
    const where: any = { deleted_at: null };
    if (custom_role_id) where.custom_role_id = custom_role_id;
    if (search)
      where.OR = [
        { name:     { contains: search, mode: 'insensitive' } },
        { lastname: { contains: search, mode: 'insensitive' } },
        { username: { contains: search, mode: 'insensitive' } },
        { email:    { contains: search, mode: 'insensitive' } },
        { dni:      { contains: search, mode: 'insensitive' } },
      ];
    const result = await paginationHelper<any>(
      this.prisma.user,
      {
        select: { ...this.select, _count: { select: { sessions: { where: this.activeSessionWhere() } } } },
        where,
        orderBy: { lastname: 'asc' },
      },
      pagination,
    );
    result.data = result.data.map(({ _count, ...user }) => ({ ...user, active_sessions: _count.sessions }));
    return result;
  }

  async findOne(id: string): Promise<User> {
    return await this.getUserById(id);
  }

  async update(id: string, dto: UpdateUserDto, caller?: Caller): Promise<User> {
    const target = await this.getUserById(id);
    if (target.custom_role?.system_slug === 'SUPERADMIN' && caller?.system_slug !== 'SUPERADMIN') {
      throw new ForbiddenException('Solo un Superadmin puede modificar cuentas Superadmin');
    }

    if (dto.custom_role_id !== undefined) {
      const customRole = await this.prisma.customRole.findFirst({
        where: { id: dto.custom_role_id, deleted_at: null },
        select: { system_slug: true },
      });
      if (!customRole) throw new BadRequestException('Rol personalizado no encontrado');
      if (customRole.system_slug === 'SUPERADMIN' && caller?.system_slug !== 'SUPERADMIN') {
        throw new ForbiddenException('Solo un Superadmin puede asignar el rol Superadmin');
      }
    }

    const { password, ...res } = dto;
    if (res.access_start !== undefined || res.access_end !== undefined || res.access_days !== undefined)
      Object.assign(res, this.normalizeSchedule(res, target));
    // "Solo app móvil" implica una única sesión (un solo celular vinculado)
    if (res.mobile_only ?? target.mobile_only) res.max_sessions = 1;
    const data: any = { ...res, updated_at: timezoneHelper() };
    if (password) data.password = bcrypt.hashSync(password, 10);

    const changes: Record<string, any> = {};
    for (const key of Object.keys(res) as (keyof typeof res)[]) {
      if (res[key] !== undefined && String(res[key]) !== String(target[key])) {
        changes[key] = { from: target[key], to: res[key] };
      }
    }
    if (password) changes['password'] = '(actualizada)';

    try {
      await this.prisma.user.update({ data, where: { id } });
    } catch (e) {
      this.handlePrismaError(e);
    }

    await this.audit.log({
      action: 'UPDATE',
      entity: 'User',
      entity_id: id,
      changes: { target_username: target.username, ...changes },
      performed_by: caller?.username,
    });

    // Aplicar al instante en los dispositivos del usuario afectado
    if (changes['mobile_only'] && res.mobile_only) {
      // Las sesiones abiertas (web o sin firma) dejan de valer: debe entrar por la app
      await this.sessionEvents.revokeAllForUser(id, MOBILE_ONLY_ENABLED);
    } else if (changes['max_sessions'] && res.max_sessions! < target.max_sessions) {
      await this.sessionEvents.enforceSessionLimit(id, res.max_sessions!, SESSION_LIMIT_REDUCED);
    }
    // El pin de ubicación viaja con los permisos (custom-role/mine): el front lo aplica sin recargar
    if (changes['custom_role_id'] || changes['show_location_pin']) {
      this.sessionEvents.notifyPermsChanged([id]);
    }
    // Nuevo horario que ya no incluye la hora actual: se cierran sus sesiones abiertas
    if (changes['access_start'] || changes['access_end'] || changes['access_days']) {
      const updated = await this.getUserById(id);
      if (!checkSchedule(updated).allowed) await this.sessionEvents.revokeAllForUser(id, OUT_OF_SCHEDULE);
    }

    return await this.getUserById(id);
  }

  async toggleDelete(id: string, caller?: Caller): Promise<any> {
    const user = await this.getUserById(id, true);
    if (user.custom_role?.system_slug === 'SUPERADMIN' && caller?.system_slug !== 'SUPERADMIN') {
      throw new ForbiddenException('Solo un Superadmin puede eliminar cuentas Superadmin');
    }
    const inactive = user.deleted_at;
    const deleted_at = inactive ? null : timezoneHelper();
    await this.prisma.user.update({
      data: { updated_at: timezoneHelper(), deleted_at },
      where: { id },
    });

    if (!inactive) await this.sessionEvents.revokeAllForUser(id, USER_DISABLED);

    const action = inactive ? 'RESTORE' : 'DELETE';
    await this.audit.log({
      action,
      entity: 'User',
      entity_id: id,
      changes: { target_username: user.username, target_system_slug: user.custom_role?.system_slug },
      performed_by: caller?.username,
    });

    return { action: inactive ? 'Restore' : 'Delete', id };
  }

  // Desvincula el celular: el próximo login desde la app vincula el nuevo equipo
  async resetDevice(id: string, caller?: Caller) {
    const target = await this.getUserById(id);
    if (target.custom_role?.system_slug === 'SUPERADMIN' && caller?.system_slug !== 'SUPERADMIN') {
      throw new ForbiddenException('Solo un Superadmin puede modificar cuentas Superadmin');
    }
    await this.prisma.user.update({
      data: { device_public_key: null, device_info: null, device_bound_at: null, updated_at: timezoneHelper() },
      where: { id },
    });
    await this.sessionEvents.revokeAllForUser(id, DEVICE_RESET);
    await this.audit.log({
      action: 'DEVICE_RESET',
      entity: 'User',
      entity_id: id,
      changes: {
        target_username: target.username,
        previous_device: target.device_info ?? null,
        previous_bound_at: target.device_bound_at ?? null,
      },
      performed_by: caller?.username,
    });
    return await this.getUserById(id);
  }

  // Sesiones abiertas del usuario (no revocadas y con el token aún vigente)
  async findSessions(id: string, current_session_id?: string) {
    await this.getUserById(id, true);
    const sessions = await this.prisma.userSession.findMany({
      where: { user_id: id, ...this.activeSessionWhere() },
      orderBy: { created_at: 'desc' },
      select: { id: true, user_agent: true, ip: true, created_at: true, is_mobile: true },
    });
    return sessions.map((s) => ({ ...s, current: s.id === current_session_id }));
  }

  // Cierra una sesión (session_id) o todas las del usuario; el dispositivo se entera al instante (SSE)
  async closeSessions(id: string, session_id: string | null, caller?: Caller) {
    const target = await this.getUserById(id, true);
    if (target.custom_role?.system_slug === 'SUPERADMIN' && caller?.system_slug !== 'SUPERADMIN') {
      throw new ForbiddenException('Solo un Superadmin puede cerrar sesiones de cuentas Superadmin');
    }
    const sessions = await this.prisma.userSession.findMany({
      where: { user_id: id, revoked_at: null, ...(session_id && { id: session_id }) },
      select: { id: true },
    });
    if (session_id && !sessions.length) throw new BadRequestException('La sesión no existe o ya fue cerrada');
    await this.sessionEvents.revokeSessions(sessions.map((s) => s.id), ADMIN_LOGOUT);
    await this.audit.log({
      action: 'SESSION_CLOSE',
      entity: 'User',
      entity_id: id,
      changes: { target_username: target.username, ...(session_id ? { session_id } : { all: true }), closed: sessions.length },
      performed_by: caller?.username,
    });
    return { closed: sessions.length };
  }

  private activeSessionWhere(): Prisma.UserSessionWhereInput {
    const now = timezoneHelper();
    return {
      revoked_at: null,
      OR: [
        { is_mobile: true, refresh_expires_at: { gt: now } },
        { is_mobile: false, created_at: { gt: new Date(now.getTime() - this.webSessionTtlMs) } },
      ],
    };
  }

  // Valida el horario combinando lo enviado con lo que ya tiene el usuario
  private normalizeSchedule(dto: Partial<AccessSchedule>, current?: AccessSchedule): AccessSchedule {
    const pick = <K extends keyof AccessSchedule>(k: K) => (dto[k] !== undefined ? dto[k] : current?.[k]) ?? null;
    const access_start = pick('access_start') as string | null;
    const access_end = pick('access_end') as string | null;
    if (!access_start && !access_end) return { access_start: null, access_end: null, access_days: [] };
    if (!access_start || !access_end)
      throw new BadRequestException('Indica la hora de inicio y la hora de fin del horario de acceso');
    if (access_start === access_end)
      throw new BadRequestException('La hora de inicio y la de fin del horario no pueden ser iguales');
    const access_days = [...new Set((pick('access_days') as number[] | null) ?? [])].sort((a, b) => a - b);
    if (!access_days.length) throw new BadRequestException('Marca al menos un día del horario de acceso');
    return { access_start, access_end, access_days };
  }

  private handlePrismaError(e: any): never {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const fields = (e.meta?.target as string[]) ?? [];
      const fieldMap: Record<string, string> = {
        phone:    'El teléfono',
        email:    'El correo electrónico',
        username: 'El nombre de usuario',
        dni:      'El DNI',
      };
      const label = fields.map(f => fieldMap[f] ?? f).join(', ');
      throw new ConflictException(`${label} ya está registrado`);
    }
    throw e;
  }

  private async getUserById(id: string, toogle: boolean = false): Promise<any> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: this.select,
    });
    if (!user) throw new BadRequestException('Usuario no encontrado');
    if (user.deleted_at && !toogle) throw new BadRequestException('Usuario eliminado');
    return user;
  }
}

// "8h", "30m", "1d", "3600" (segundos) → milisegundos, como JWT_EXPIRES_IN
function parseDurationMs(value?: string): number | null {
  const match = /^\s*(\d+)\s*(s|m|h|d)?\s*$/i.exec(value ?? '');
  if (!match) return null;
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[(match[2] ?? 's').toLowerCase()]!;
  return Number(match[1]) * unit * 1000;
}
