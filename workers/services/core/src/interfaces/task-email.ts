export interface TaskEmailPreferences {
  customEmail: string | null;
  completed: boolean;
  failed: boolean;
}

export interface TaskEmailRepository {
  read(id: number): Promise<TaskEmailPreferences>;
  save(id: number, prefs: TaskEmailPreferences): Promise<void>;
}

export interface TaskEmailDelivery {
  test(email: string): Promise<boolean>;
}
