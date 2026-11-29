import { audit } from '../audit/audit.js';
import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { CurrentUser } from '../../common/types.js';
import {
  CloudinaryStorageError,
  cloudinaryConfigured,
  deleteCloudinaryImage,
  fetchCloudinaryImage,
  uploadCloudinaryImage,
} from '../../common/cloudinary.js';
import type { CourseDto } from './courses.dto.js';
import { notifyCourse } from '../notifications/notifications.js';
import { contentLanguage, translated } from '../../common/content-language.js';
@Injectable()
export class CoursesService {
  constructor(private readonly db: PrismaService) {}
  indexable() {
    return this.db.course.findMany({
      where: { published: true, archived_at: null, visibility: 'PUBLIC' },
      select: { id: true, updated_at: true },
      orderBy: { id: 'asc' },
    });
  }
  async catalog(search = '') {
    const contains = search.slice(0, 100);
    const rows = await this.db.course.findMany({
      where: {
        published: true,
        archived_at: null,
        visibility: 'PUBLIC',
        OR: [
          { title: { contains, mode: 'insensitive' } },
          { category: { contains, mode: 'insensitive' } },
        ],
      },
      include: {
        instructor: { select: { name: true } },
        lessons: {
          where: { status: 'PUBLISHED' },
          select: { chapter: true, kind: true, preview: true },
        },
        _count: {
          select: {
            lessons: { where: { status: 'PUBLISHED' } },
            assessments: { where: { published: true } },
            enrollments: {
              where: { status: 'ACTIVE', entitlement: { state: 'ACTIVE' } },
            },
          },
        },
        thumbnail: { select: { course_id: true, secure_url: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return rows.map(
      ({ instructor, _count, thumbnail, lessons, ...course }) => ({
        ...course,
        instructor_name: instructor.name,
        lesson_count: _count.lessons,
        chapter_count: new Set(
          lessons.map((lesson) => lesson.chapter?.trim() || 'Getting started'),
        ).size,
        assessment_count: _count.assessments,
        enrollment_count: _count.enrollments,
        preview_count: lessons.filter((lesson) => lesson.preview).length,
        quiz_count: lessons.filter((lesson) => lesson.kind === 'QUIZ').length,
        has_thumbnail: !!thumbnail,
        thumbnail_url: thumbnail?.secure_url ?? null,
      }),
    );
  }
  async details(id: string) {
    const row = await this.db.course.findFirst({
      where: { id, published: true, archived_at: null, visibility: 'PUBLIC' },
      include: {
        instructor: { select: { name: true } },
        thumbnail: { select: { course_id: true, secure_url: true } },
        lessons: {
          where: { status: 'PUBLISHED' },
          select: {
            id: true,
            title: true,
            chapter: true,
            position: true,
            kind: true,
            practice: true,
            preview: true,
          },
          orderBy: { position: 'asc' },
        },
      },
    });
    if (!row) throw new NotFoundException('Course not found');
    const { instructor, thumbnail, ...course } = row;
    return {
      ...course,
      instructor_name: instructor.name,
      has_thumbnail: !!thumbnail,
      thumbnail_url: thumbnail?.secure_url ?? null,
    };
  }
  async learningDetails(user: CurrentUser, id: string, language?: string) {
    if (!(await this.canAccess(user, id)))
      throw new ForbiddenException('Course access required');
    const requestedLanguage = contentLanguage(language ?? 'EN');
    const row = await this.db.course.findUniqueOrThrow({
      where: { id },
      include: {
        instructor: { select: { name: true } },
        thumbnail: { select: { secure_url: true } },
        lessons: {
          where: { status: 'PUBLISHED' },
          select: {
            id: true,
            title: true,
            chapter: true,
            position: true,
            kind: true,
            practice: true,
            preview: true,
            chapterRef: {
              select: {
                title: true,
                translations: {
                  where: { status: 'PUBLISHED' },
                  select: { language: true, title: true },
                },
              },
            },
            translations: {
              where: { status: 'PUBLISHED' },
              select: { language: true, title: true },
            },
          },
          orderBy: { position: 'asc' },
        },
      },
    });
    const { instructor, thumbnail, ...course } = row;
    const localizedLessons = course.lessons.map((lesson) => {
      const lessonTranslation = translated(lesson.translations, requestedLanguage);
      const chapterTranslation = translated(lesson.chapterRef?.translations ?? [], requestedLanguage);
      const { translations: _translations, chapterRef, ...base } = lesson;
      return {
        ...base,
        title: lessonTranslation?.title ?? lesson.title,
        chapter: chapterTranslation?.title ?? chapterRef?.title ?? lesson.chapter,
        translation_fallback: lessonTranslation?.language !== requestedLanguage,
      };
    });
    return {
      ...course,
      lessons: localizedLessons,
      content_language: requestedLanguage,
      translation_fallback: localizedLessons.some((lesson) => lesson.translation_fallback),
      instructor_name: instructor.name,
      has_thumbnail: !!thumbnail,
      thumbnail_url: thumbnail?.secure_url ?? null,
    };
  }
  async owned(user: CurrentUser) {
    const rows = await this.db.course.findMany({
      where: ['ADMIN', 'SUPER_ADMIN'].includes(user.role)
        ? {}
        : { instructor_id: user.id },
      include: {
        instructor: { select: { name: true } },
        _count: {
          select: {
            lessons: true,
            enrollments: {
              where: { status: 'ACTIVE', entitlement: { state: 'ACTIVE' } },
            },
          },
        },
        thumbnail: { select: { course_id: true, secure_url: true } },
      },
      orderBy: { created_at: 'desc' },
    });
    return rows.map(({ thumbnail, instructor, ...course }) => ({
      ...course,
      has_thumbnail: !!thumbnail,
      thumbnail_url: thumbnail?.secure_url ?? null,
      instructor_name: instructor.name,
    }));
  }
  async transfer(
    user: CurrentUser,
    id: string,
    ownerId: string,
    reason: string,
  ) {
    if (user.role !== 'SUPER_ADMIN')
      throw new ForbiddenException('Only Super Admin can transfer ownership');
    return this.db.atomic(async (tx) => {
      const course = await tx.course.findUniqueOrThrow({ where: { id } });
      const instructor = await tx.user.findFirst({
        where: {
          id: ownerId,
          role: 'INSTRUCTOR',
          active: true,
          suspended: false,
        },
      });
      if (!instructor)
        throw new ForbiddenException('Select an active instructor');
      await tx.course.update({
        where: { id },
        data: { instructor_id: ownerId },
      });
      await audit(tx, {
        actor: user,
        target: ownerId,
        action: 'COURSE_OWNER_TRANSFERRED',
        description: 'Course ownership transferred.',
        reason,
        resourceType: 'COURSE',
        resourceId: id,
        oldValues: { instructor_id: course.instructor_id },
        newValues: { instructor_id: ownerId },
      });
      return { transferred: true };
    });
  }
  async managedDetails(user: CurrentUser, id: string) {
    await this.assertOwner(user, id);
    const row = await this.db.course.findUniqueOrThrow({
      where: { id },
      include: {
        instructor: { select: { name: true } },
        thumbnail: { select: { course_id: true, secure_url: true } },
        _count: {
          select: {
            lessons: true,
            assessments: true,
            enrollments: {
              where: { status: 'ACTIVE', entitlement: { state: 'ACTIVE' } },
            },
          },
        },
      },
    });
    const { thumbnail, instructor, ...course } = row;
    return {
      ...course,
      has_thumbnail: !!thumbnail,
      thumbnail_url: thumbnail?.secure_url ?? null,
      instructor_name: instructor.name,
    };
  }
  async publicThumbnail(id: string) {
    const image = await this.db.courseThumbnail.findFirst({
      where: {
        course_id: id,
        course: { visibility: 'PUBLIC', published: true, archived_at: null },
      },
      select: { content: true, mime_type: true, secure_url: true },
    });
    if (!image) throw new NotFoundException('Thumbnail not found');
    return this.thumbnailResponse(image);
  }
  async authorizedThumbnail(user: CurrentUser, id: string) {
    if (!(await this.canAccess(user, id)))
      throw new NotFoundException('Thumbnail not found');
    const image = await this.db.courseThumbnail.findUnique({
      where: { course_id: id },
      select: { content: true, mime_type: true, secure_url: true },
    });
    if (!image) throw new NotFoundException('Thumbnail not found');
    return this.thumbnailResponse(image);
  }
  async saveThumbnail(
    user: CurrentUser,
    id: string,
    content: Buffer,
    mime: string,
  ) {
    await this.assertOwner(user, id);
    if (!cloudinaryConfigured())
      throw new ServiceUnavailableException(
        'Cloudinary storage is not configured. Contact an administrator.',
      );
    const previous = await this.db.courseThumbnail.findUnique({
      where: { course_id: id },
      select: { public_id: true, storage_provider: true },
    });
    let uploaded;
    try {
      uploaded = await uploadCloudinaryImage(
        content,
        mime,
        `learnova/course-thumbnails/${id}-${randomUUID()}`,
      );
    } catch (error) {
      if (error instanceof CloudinaryStorageError) {
        if (error.code === 'permission_denied')
          throw new ServiceUnavailableException(
            'Cloudinary upload permission is missing. Enable create/upload permission for the backend API key.',
          );
        if (error.code === 'authentication_failed')
          throw new ServiceUnavailableException(
            'Cloudinary credentials were rejected. Check the backend Cloudinary settings.',
          );
        if (error.code === 'not_configured' || error.code === 'configuration_incomplete')
          throw new ServiceUnavailableException(
            'Cloudinary is not fully configured on the backend.',
          );
      }
      throw new ServiceUnavailableException(
        'Cloudinary could not store the course thumbnail. Check the backend storage logs.',
      );
    }
    try {
      const saved = await this.db.courseThumbnail.upsert({
        where: { course_id: id },
        create: {
          course_id: id,
          content: null,
          mime_type: mime,
          storage_provider: 'cloudinary',
          public_id: uploaded.public_id,
          secure_url: uploaded.secure_url,
        },
        update: {
          content: null,
          mime_type: mime,
          storage_provider: 'cloudinary',
          public_id: uploaded.public_id,
          secure_url: uploaded.secure_url,
        },
        select: {
          course_id: true,
          public_id: true,
          secure_url: true,
          storage_provider: true,
        },
      });
      if (
        saved.course_id !== id ||
        saved.storage_provider !== 'cloudinary' ||
        saved.public_id !== uploaded.public_id ||
        saved.secure_url !== uploaded.secure_url
      ) {
        throw new Error('Course thumbnail persistence verification failed');
      }
    } catch (error) {
      await deleteCloudinaryImage(uploaded.public_id, 'upload', 'image').catch(() => undefined);
      throw error;
    }
    if (previous?.storage_provider === 'cloudinary' && previous.public_id)
      await deleteCloudinaryImage(previous.public_id).catch(() => undefined);
    // Return the persisted course only after the thumbnail row has been
    // committed, so the client can replace its optimistic view with fresh
    // database-backed state.
    return this.managedDetails(user, id);
  }
  async removeThumbnail(user: CurrentUser, id: string) {
    await this.assertOwner(user, id);
    const previous = await this.db.courseThumbnail.findUnique({
      where: { course_id: id },
      select: { public_id: true, storage_provider: true },
    });
    await this.db.courseThumbnail.deleteMany({ where: { course_id: id } });
    if (previous?.storage_provider === 'cloudinary' && previous.public_id)
      await deleteCloudinaryImage(previous.public_id);
    return { message: 'Thumbnail removed' };
  }
  private async thumbnailResponse(image: {
    content: Uint8Array | null;
    mime_type: string;
    secure_url: string | null;
  }) {
    return {
      content: image.secure_url
        ? await fetchCloudinaryImage(image.secure_url)
        : Buffer.from(image.content ?? []),
      mime_type: image.mime_type,
    };
  }
  async assertOwner(
    user: CurrentUser,
    id: string,
    client?: Prisma.TransactionClient,
  ) {
    const course = await (client ?? this.db).course.findUnique({
      where: { id },
    });
    if (!course) throw new NotFoundException('Course not found');
    if (
      !['ADMIN', 'SUPER_ADMIN'].includes(user.role) &&
      !(user.role === 'INSTRUCTOR' && course.instructor_id === user.id)
    )
      throw new ForbiddenException('You may manage only your own courses');
    return course;
  }
  async preview(user: CurrentUser, id: string) {
    await this.assertOwner(user, id);
    return this.db.course.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        title: true,
        description: true,
        category: true,
        price_minor: true,
        currency: true,
        published: true,
        visibility: true,
        lessons: {
          select: {
            id: true,
            title: true,
            chapter: true,
            position: true,
            kind: true,
            practice: true,
            preview: true,
          },
          orderBy: { position: 'asc' },
        },
      },
    });
  }
  async archive(user: CurrentUser, id: string, archived: boolean) {
    await this.assertOwner(user, id);
    return this.db.course.update({
      where: { id },
      data: { archived_at: archived ? new Date() : null },
      select: { id: true, archived_at: true },
    });
  }
  create(user: CurrentUser, dto: CourseDto) {
    return this.db.course.create({
      data: {
        title: dto.title,
        description: dto.description,
        category: dto.category,
        price_minor: dto.price_minor,
        currency: dto.currency,
        published: dto.published ?? false,
        visibility: dto.visibility ?? 'PRIVATE',
        instructor_id: user.id,
      },
    });
  }
  async update(user: CurrentUser, id: string, dto: CourseDto) {
    await this.assertOwner(user, id);
    return this.db.atomic(async (tx) => {
      const previous = await this.assertOwner(user, id, tx);
      const updated = await tx.course.update({ where: { id }, data: dto });
      if (previous.published !== updated.published)
        await audit(tx, {
          actor: user,
          target: previous.instructor_id,
          action: updated.published ? 'COURSE_PUBLISHED' : 'COURSE_UNPUBLISHED',
          description: `Course ${updated.published ? 'published' : 'unpublished'}: ${updated.title}`,
          resourceType: 'COURSE',
          resourceId: id,
        });
      await notifyCourse(tx, id, {
        // At most one "course updated" notice per day.
        event_key: `course:${id}:${updated.updated_at.toISOString().slice(0, 10)}`,
        kind: 'COURSE',
        title: `Course updated: ${updated.title}`,
        message: 'Your instructor updated the course information.',
        href: `/learn/${id}?tab=overview`,
      });
      return updated;
    });
  }
  async canAccess(
    user: CurrentUser,
    courseId: string,
    client?: Prisma.TransactionClient,
  ) {
    const db = client ?? this.db,
      course = await db.course.findUnique({ where: { id: courseId } });
    if (!course) return false;
    if (
      ['ADMIN', 'SUPER_ADMIN'].includes(user.role) ||
      (user.role === 'INSTRUCTOR' && course.instructor_id === user.id)
    )
      return true;
    if (!course.published) return false;
    const enrollment = await db.enrollment.findUnique({
      where: { user_id_course_id: { user_id: user.id, course_id: courseId } },
      include: { payment: true, entitlement: true },
    });
    return (
      !!enrollment &&
      enrollment.status === 'ACTIVE' &&
      enrollment.entitlement?.state === 'ACTIVE' &&
      (!enrollment.payment_id ||
        (enrollment.payment !== null &&
          ['SUCCEEDED', 'APPROVED'].includes(enrollment.payment.status) &&
          enrollment.payment.user_id === user.id &&
          enrollment.payment.course_id === courseId))
    );
  }
}
