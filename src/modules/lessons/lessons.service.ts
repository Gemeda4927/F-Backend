import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { CurrentUser } from '../../common/types.js';
import { CoursesService } from '../courses/courses.service.js';
import type { LessonDto, QuestionDto } from './lessons.dto.js';
import { notifyCourse } from '../notifications/notifications.js';
import { audit } from '../audit/audit.js';
import { ensureChapter } from '../studio/curriculum.js';
import { contentLanguage, translated } from '../../common/content-language.js';

const day = () => new Date().toISOString().slice(0, 10);
@Injectable()
export class LessonsService {
  constructor(
    private readonly db: PrismaService,
    private readonly courses: CoursesService,
  ) {}
  async authorized(user: CurrentUser | undefined, id: string, language?: string) {
    const requestedLanguage = contentLanguage(language);
    const lesson = await this.db.lesson.findUnique({
      where: { id },
      include: {
        course: {
          select: {
            published: true,
            archived_at: true,
            visibility: true,
            instructor_id: true,
          },
        },
        translations: {
          where: { status: 'PUBLISHED' },
          select: { language: true, title: true, description: true, content: true, quiz: true },
        },
      },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    // Draft topics exist only for course managers until they are published.
    if (
      lesson.status === 'DRAFT' &&
      !(
        user &&
        (['ADMIN', 'SUPER_ADMIN'].includes(user.role) ||
          (user.role === 'INSTRUCTOR' &&
            lesson.course.instructor_id === user.id))
      )
    )
      throw new NotFoundException('Lesson not found');
    if (
      !(
        lesson.preview &&
        lesson.course.published &&
        !lesson.course.archived_at &&
        lesson.course.visibility === 'PUBLIC'
      ) &&
      (!user || !(await this.courses.canAccess(user, lesson.course_id)))
    )
      throw new ForbiddenException(
        'Purchase this course to access this lesson',
      );
    const { course, translations, ...safe } = lesson;
    const selected = translated(translations, requestedLanguage);
    return {
      ...safe,
      title: selected?.title ?? lesson.title,
      description: selected?.description ?? '',
      content: selected?.content ?? lesson.content,
      quiz: selected?.quiz ?? lesson.quiz,
      content_language: selected?.language ?? 'EN',
      translation_fallback: selected?.language !== requestedLanguage,
      published: course.published,
    };
  }
  private safe(lesson: Awaited<ReturnType<LessonsService['authorized']>>) {
    const {
      storage_path,
      quiz,
      published: _published,
      draft: _draft,
      revision: _revision,
      chapter_id: _chapterId,
      content_language: _contentLanguage,
      published_at: _publishedAt,
      ...safe
    } = lesson;
    return {
      ...safe,
      has_file: !!storage_path,
      quiz:
        (quiz as unknown as QuestionDto[] | null)?.map((q) => ({
          question: q.question,
          options: q.options,
        })) ?? [],
    };
  }
  async detail(user: CurrentUser, id: string, language?: string) {
    return this.safe(await this.authorized(user, id, language));
  }
  async preview(id: string, language?: string) {
    return this.safe(await this.authorized(undefined, id, language));
  }
  async save(user: CurrentUser, courseId: string, dto: LessonDto, id?: string) {
    await this.courses.assertOwner(user, courseId);
    if (dto.practice && dto.kind !== 'QUIZ')
      throw new BadRequestException('Practice tests must use quiz questions');
    if (
      dto.kind === 'QUIZ' &&
      (!dto.quiz?.length ||
        dto.quiz.some((q) => q.correctIndex >= q.options.length))
    )
      throw new BadRequestException(
        'Provide valid quiz questions and answer indices',
      );
    const { quiz, ...rest } = dto;
    if (
      dto.chapter !== undefined &&
      (typeof dto.chapter !== 'string' || !dto.chapter.trim())
    )
      throw new BadRequestException('Enter a chapter name');
    const data = {
      ...rest,
      draft: Prisma.DbNull,
      quiz:
        dto.kind === 'QUIZ'
          ? (quiz as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
    };
    if (id) {
      const existing = await this.db.lesson.findFirst({
        where: { id, course_id: courseId },
      });
      if (!existing) throw new NotFoundException();
      return this.db.atomic(async (tx) => {
        await this.courses.assertOwner(user, courseId, tx);
        if (
          await tx.lesson.findFirst({
            where: {
              course_id: courseId,
              position: dto.position,
              id: { not: id },
            },
            select: { id: true },
          })
        )
          throw new ConflictException(
            `Content order ${dto.position} is already used in this course. Choose a different order.`,
          );
        const chapter = await ensureChapter(
          tx,
          courseId,
          dto.chapter ?? existing.chapter,
        );
        const updated = await tx.lesson.update({
          where: { id },
          data: {
            ...data,
            chapter: chapter.title,
            chapter_id: chapter.id,
            status: 'PUBLISHED',
            published_at: existing.published_at ?? new Date(),
            revision: { increment: 1 },
          },
          select: { id: true },
        });
        await audit(tx, {
          actor: user,
          target: user.id,
          action: 'LESSON_UPDATED',
          description: `Topic updated: ${dto.title}`,
          resourceType: 'LESSON',
          resourceId: id,
        });
        await notifyCourse(tx, courseId, {
          // At most one "updated" notice per topic per day, however often it is saved.
          event_key: `lesson-update:${id}:${day()}`,
          kind: 'CONTENT',
          title: `Lesson updated: ${dto.title}`,
          message: 'Your instructor updated this learning activity.',
          href: `/learn/${courseId}/activities/${id}?type=lesson`,
        });
        return updated;
      });
    }
    return this.db.atomic(async (tx) => {
        await this.courses.assertOwner(user, courseId, tx);
      if (
        await tx.lesson.findFirst({
          where: { course_id: courseId, position: dto.position },
          select: { id: true },
        })
      )
        throw new ConflictException(
          `Content order ${dto.position} is already used in this course. Choose a different order.`,
        );
      const chapter = await ensureChapter(tx, courseId, dto.chapter ?? '');
      const lesson = await tx.lesson.create({
        data: {
          ...data,
          course_id: courseId,
          chapter: chapter.title,
          chapter_id: chapter.id,
          status: 'PUBLISHED',
          published_at: new Date(),
        },
        select: { id: true },
      });
      await audit(tx, {
        actor: user,
        target: user.id,
        action: 'LESSON_CREATED',
        description: `Topic created: ${dto.title}`,
        resourceType: 'LESSON',
        resourceId: lesson.id,
      });
      await notifyCourse(tx, courseId, {
        event_key: `lesson:${lesson.id}`,
        kind: dto.kind === 'QUIZ' ? 'QUIZ' : 'CONTENT',
        title: `New ${dto.practice ? 'practice test' : dto.kind === 'QUIZ' ? 'quiz' : 'lesson'}: ${dto.title}`,
        message: 'New learning content is available.',
        href: `/learn/${courseId}/activities/${lesson.id}?type=lesson`,
      });
      return lesson;
    });
  }
  async progress(user: CurrentUser, courseId: string) {
    if (!(await this.courses.canAccess(user, courseId)))
      throw new ForbiddenException('Course access required');
    return this.db.learningProgress.findMany({
      where: { user_id: user.id, lesson: { course_id: courseId } },
    });
  }
  async sectionProgress(user: CurrentUser, id: string) {
    const lesson = await this.authorized(user, id);
    if (!(await this.courses.canAccess(user, lesson.course_id)))
      throw new ForbiddenException('Enrollment required');
    return this.db.lessonSectionProgress.findMany({
      where: { user_id: user.id, lesson_id: id },
      select: { section_id: true, completed_at: true, last_visited: true },
      orderBy: { completed_at: 'asc' },
    });
  }
  async completeSection(user: CurrentUser, id: string, sectionId: string) {
    if (user.role !== 'STUDENT')
      throw new ForbiddenException('Only student accounts record learning progress');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(sectionId) || sectionId.length > 180)
      throw new BadRequestException('Invalid section identifier');
    const lesson = await this.authorized(user, id);
    if (!(await this.courses.canAccess(user, lesson.course_id)))
      throw new ForbiddenException('Enrollment required');
    return this.db.lessonSectionProgress.upsert({
      where: { user_id_lesson_id_section_id: { user_id: user.id, lesson_id: id, section_id: sectionId } },
      create: { user_id: user.id, lesson_id: id, section_id: sectionId },
      update: { completed_at: new Date(), last_visited: new Date() },
      select: { section_id: true, completed_at: true, last_visited: true },
    });
  }
  async complete(user: CurrentUser, id: string, answers?: number[]) {
    if (user.role !== 'STUDENT')
      throw new ForbiddenException(
        'Only student accounts record learning progress',
      );
    const lesson = await this.authorized(user, id);
    if (!(await this.courses.canAccess(user, lesson.course_id)))
      throw new ForbiddenException('Enrollment required');
    let score: number | null = null;
    if (lesson.kind === 'QUIZ') {
      const quiz = lesson.quiz as unknown as QuestionDto[];
      if (!answers || answers.length !== quiz.length)
        throw new BadRequestException('Answer every quiz question');
      score = Math.round(
        (100 * quiz.filter((q, i) => q.correctIndex === answers[i]).length) /
          quiz.length,
      );
      if (
        answers.some(
          (answer, i) =>
            !Number.isInteger(answer) ||
            answer < 0 ||
            answer >= quiz[i].options.length,
        )
      )
        throw new BadRequestException(
          'Select a valid answer for every question',
        );
      if (score < 70) return { passed: false, score };
    }
    await this.db.atomic(async (tx) => {
      if (!(await this.courses.canAccess(user, lesson.course_id, tx)))
        throw new ForbiddenException('Enrollment required');
      return tx.learningProgress.upsert({
        where: { user_id_lesson_id: { user_id: user.id, lesson_id: id } },
        create: { user_id: user.id, lesson_id: id, score },
        update: { score, completed_at: new Date() },
      });
    });
    return {
      passed: true,
      score,
      explanations:
        lesson.kind === 'QUIZ'
          ? (lesson.quiz as unknown as QuestionDto[]).map((q) => ({
              question: q.question,
              correctIndex: q.correctIndex,
              explanation: q.explanation ?? '',
            }))
          : [],
    };
  }
}
